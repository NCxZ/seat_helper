importScripts('nacl.min.js');

let monitoringInterval = null;
let currentConfig = null;
let isChecking = false;
let cachedTrains = null;

// Listen for network requests to capture the Authorization token
chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
        const authHeader = details.requestHeaders.find(h => h.name.toLowerCase() === 'authorization');
        const unitIdHeader = details.requestHeaders.find(h => h.name.toLowerCase() === 'unit-id');

        if (authHeader || unitIdHeader) {
            // Store ALL headers to ensure we mimic the browser request exactly (needed for unit-id etc.)
            const headers = {};
            details.requestHeaders.forEach(h => {
                // Filter out unsafe headers that browser might reject or auto-fill
                if (!['content-length', 'host', 'connection', 'origin', 'referer', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user', 'sec-fetch-dest', 'accept-encoding'].includes(h.name.toLowerCase())) {
                    headers[h.name] = h.value;
                }
            });

            chrome.storage.local.set({
                'authToken': authHeader ? authHeader.value : "no-token",
                'apiHeaders': headers
            }, () => {
                console.log('Headers captured.');
            });
        }
    },
    { urls: ["*://web-api-prod-ytp.tcddtasimacilik.gov.tr/*"] },
    ["requestHeaders", "extraHeaders"]
);



// Listen for messages from popup
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "START_MONITORING") {
        startMonitoring(request.config);
        sendResponse({ status: "started" });
    } else if (request.action === "STOP_MONITORING") {
        stopMonitoring();
        sendResponse({ status: "stopped" });
    } else if (request.action === "FETCH_SEFERLER") {
        postRequest(request.url, request.body, request.token, request.apiHeaders)
            .then(data => sendResponse({ data: data }))
            .catch(err => sendResponse({ error: err.message }));
        return true;
    } else if (request.action === "FETCH_STATIONS") {
        fetchStations()
            .then(data => sendResponse({ data: data }))
            .catch(err => sendResponse({ error: err.message }));
        return true;
    } else if (request.action === "BOOKING_SUCCESS") {
        console.log("Booking success reported (Unlimited Mode).");
    }
});





// Load state on startup
chrome.storage.local.get(['monitoringConfig', 'isMonitoring'], async (data) => {
    if (data.isMonitoring && data.monitoringConfig) {
        startMonitoring(data.monitoringConfig);
    }
});

function startMonitoring(config) {
    if (monitoringInterval) clearInterval(monitoringInterval);
    currentConfig = config;
    cachedTrains = null;

    chrome.storage.local.set({ isMonitoring: true, monitoringConfig: config });

    console.log("Monitoring started with config:", config);
    checkSeats(); // Immediate check
    monitoringInterval = setInterval(checkSeats, 1000); // Check every 1 second
}

function stopMonitoring() {
    if (monitoringInterval) clearInterval(monitoringInterval);
    monitoringInterval = null;
    currentConfig = null;

    // Do NOT clear daily usage stats here. They persist until day changes.

    chrome.storage.local.set({ isMonitoring: false });
    console.log("Monitoring stopped.");
}


let bookingClasses = [];

async function fetchBookingClasses() {
    try {
        const response = await fetch("https://cdn-api-prod-ytp.tcddtasimacilik.gov.tr/datas/booking-classes.json?environment=dev&userId=1");
        if (response.ok) {
            bookingClasses = await response.json();
            console.log("Booking classes loaded:", bookingClasses.length);
        }
    } catch (e) {
        console.error("Failed to load booking classes:", e);
    }
}

// Call immediately
fetchBookingClasses();

async function checkSeats() {
    if (!currentConfig) return;
    if (isChecking) {
        console.log("Check skipped - previous check still in progress.");
        return;
    }

    isChecking = true;

    try {

        const { departure, arrival, apiDate, time, departureId, arrivalId, gender } = currentConfig;

        // Get token and headers
        const { authToken, apiHeaders } = await chrome.storage.local.get(["authToken", "apiHeaders"]);
        if (!authToken) {
            console.error("No auth token available. Please refresh TCDD page.");
            return;
        }

        // Optimized: Use cached trains if available, otherwise fetch
        let matchingTrains = [];

        if (cachedTrains && cachedTrains.length > 0) {
            matchingTrains = cachedTrains;
        } else {
            console.log("Fetching train list (First run only)...");
            const seferUrl = "https://web-api-prod-ytp.tcddtasimacilik.gov.tr/tms/train/train-availability?environment=dev&userId=1";

            const seferBody = {
                searchRoutes: [{
                    departureStationId: departureId,
                    departureStationName: departure,
                    arrivalStationId: arrivalId,
                    arrivalStationName: arrival,
                    departureDate: apiDate
                }],
                passengerTypeCounts: [{ id: 0, count: 1 }],
                searchReservation: false,
                blTrainTypes: ["TURISTIK_TREN"]
            };

            // Ensure booking classes are loaded
            if (bookingClasses.length === 0) await fetchBookingClasses();

            const responseData = await postRequest(seferUrl, seferBody, authToken, apiHeaders);

            let allTrains = [];
            if (responseData && responseData.trainLegs && responseData.trainLegs.length > 0) {
                responseData.trainLegs.forEach(leg => {
                    if (leg.trainAvailabilities) {
                        leg.trainAvailabilities.forEach(availability => {
                            if (availability && Array.isArray(availability.trains)) {
                                allTrains.push(...availability.trains);
                            }
                        });
                    }
                });
            } else if (Array.isArray(responseData)) {
                allTrains = responseData;
            }

            if (allTrains.length === 0) {
                console.log("Check seats: No trains found.");
                return;
            }

            const matchesTimes = currentConfig.times || [currentConfig.time];
            matchingTrains = allTrains.filter(train => {
                let timeStr = "";
                if (train.segments && train.segments.length > 0) {
                    const d = new Date(train.segments[0].departureTime);
                    timeStr = d.toLocaleTimeString("tr-TR", { hour: '2-digit', minute: '2-digit' });
                }
                return matchesTimes.includes(timeStr);
            });

            if (matchingTrains.length > 0) {
                console.log(`Caching ${matchingTrains.length} matching trains for future checks.`);
                cachedTrains = matchingTrains;
            } else {
                console.warn("No matching trains found for the selected time.");
                return;
            }
        }

        for (const targetTrain of matchingTrains) {
            console.log(`Checking train: ${targetTrain.name} (${targetTrain.id})`);



            try {
                const seatMapUrl = "https://web-api-prod-ytp.tcddtasimacilik.gov.tr/tms/seat-maps/load-by-train-id?environment=dev&userId=1";
                const seatMapBody = {
                    fromStationId: departureId,
                    toStationId: arrivalId,
                    trainId: targetTrain.id,
                    legIndex: 0
                };
                const seatMapData = await postRequest(seatMapUrl, seatMapBody, authToken, apiHeaders);

                if (seatMapData && seatMapData.seatMaps) {
                    let foundSeats = []; // Array of { vagon: "", seat: "", classId: "" }
                    const neededSeats = parseInt(currentConfig.passengerCount, 10) || 1;
                    const yanYana = currentConfig.yanYana === true;

                    // Iterate over wagons in the response
                    for (let i = 0; i < seatMapData.seatMaps.length; i++) {
                        const wagon = seatMapData.seatMaps[i];
                        if (wagon.availableSeatCount > 0) {
                            const allSeats = wagon.seatPrices || [];
                            const occupiedSeats = wagon.allocationSeats || [];

                            // Filter: Purchasable = All - Occupied
                            const purchasableSeats = allSeats.filter(seat => {
                                const isOccupied = occupiedSeats.some(occ => occ.seatNumber === seat.seatNumber);
                                return !isOccupied;
                            });

                            if (purchasableSeats.length > 0) {
                                const vagonInfo = wagon.wagonNo || (i + 1).toString();
                                const allowedClasses = currentConfig.allowedClasses || {};

                                // Get all valid purchasable seats based on user preferences
                                const validPurchasableSeats = purchasableSeats.filter(seat => {
                                    for (const key in allowedClasses) {
                                        const val = allowedClasses[key];
                                        if (val && typeof val === 'object' && val.checked && val.id === seat.cabinClassId) return true;
                                    }
                                    const classInfo = bookingClasses.find(bc => bc.cabinClass && bc.cabinClass.id === seat.cabinClassId);
                                    if (classInfo) {
                                        const val = allowedClasses[classInfo.name];
                                        if (val === true) return true;
                                        if (val && typeof val === 'object' && val.checked) return true;
                                    }
                                    return false;
                                });

                                if (validPurchasableSeats.length > 0) {
                                    if (neededSeats === 2 && yanYana) {
                                        // Find side-by-side seats in this wagon (A-B or C-D pair in same row)
                                        const rowMap = {};
                                        for (const s of validPurchasableSeats) {
                                            const match = s.seatNumber.match(/^(\d+)([A-Z])$/i);
                                            if (match) {
                                                const row = match[1];
                                                const letter = match[2].toUpperCase();
                                                if (!rowMap[row]) rowMap[row] = [];
                                                rowMap[row].push({ letter, seatObj: s });
                                            }
                                        }

                                        for (const row in rowMap) {
                                            const letters = rowMap[row].map(x => x.letter);
                                            // Check for A-B pair
                                            if (letters.includes('A') && letters.includes('B')) {
                                                const seatA = rowMap[row].find(x => x.letter === 'A').seatObj;
                                                const seatB = rowMap[row].find(x => x.letter === 'B').seatObj;
                                                foundSeats = [
                                                    { vagon: vagonInfo, seat: seatA.seatNumber, classId: seatA.cabinClassId },
                                                    { vagon: vagonInfo, seat: seatB.seatNumber, classId: seatB.cabinClassId }
                                                ];
                                                break; // Found a pair, break row loop
                                            }
                                            // Check for C-D pair
                                            if (letters.includes('C') && letters.includes('D')) {
                                                const seatC = rowMap[row].find(x => x.letter === 'C').seatObj;
                                                const seatD = rowMap[row].find(x => x.letter === 'D').seatObj;
                                                foundSeats = [
                                                    { vagon: vagonInfo, seat: seatC.seatNumber, classId: seatC.cabinClassId },
                                                    { vagon: vagonInfo, seat: seatD.seatNumber, classId: seatD.cabinClassId }
                                                ];
                                                break; // Found a pair, break row loop
                                            }
                                        }
                                    } else {
                                        // Pick any valid seat(s) needed
                                        for (const s of validPurchasableSeats) {
                                            // Ensure not picking the exact same seat twice (already handled uniquely by filter, but check length)
                                            if (foundSeats.length < neededSeats) {
                                                foundSeats.push({ vagon: vagonInfo, seat: s.seatNumber, classId: s.cabinClassId });
                                            }
                                        }
                                    }

                                    // Stop exploring other wagons if we have enough seats
                                    if (foundSeats.length === neededSeats) break;
                                }
                            }
                        }
                    }

                    if (foundSeats.length === neededSeats) {
                        const seatLabels = foundSeats.map(s => `${s.vagon}.Vagon ${s.seat}`).join(" ve ");
                        const successMsg = `KOLTUK BULUNDU! ${targetTrain.name} - ${seatLabels}`;
                        console.log(`STOPPING: Proceeding with seats:`, JSON.stringify(foundSeats));

                        chrome.runtime.sendMessage({ action: "LOG", message: successMsg }).catch(() => { });

                        const configToUse = { ...currentConfig };
                        let targetTime = "Any";
                        if (targetTrain.segments && targetTrain.segments.length > 0) {
                            const d = new Date(targetTrain.segments[0].departureTime);
                            targetTime = d.toLocaleTimeString("tr-TR", { hour: '2-digit', minute: '2-digit' });
                        }

                        stopMonitoring();
                        console.log("Proceeding to UI automation...");

                        // Adjust parameter payload for automation script
                        // Pass an array of target seats
                        notifyAndAct(configToUse, targetTrain.id, foundSeats, targetTime);
                        return;
                    }
                }
            } catch (e) {
                console.error("Error identifying specific seat:", e);
            }
        }

    } catch (err) {
        console.error("Check loop error:", err);
    } finally {
        isChecking = false;
    }
}

async function postRequest(url, body, token, savedHeaders = {}) {
    console.log(`Sending POST to ${url}`);

    const headers = {
        ...savedHeaders,
        "Content-Type": "application/json"
    };

    // Ensure we send unit-id if it wasn't intercepted
    if (!headers["unit-id"]) headers["unit-id"] = "3895";

    // Set Authorization only if it's a real token
    if (token && token !== "no-token" && token !== "not-needed") {
        headers["Authorization"] = token;
    } else {
        delete headers["authorization"];
        delete headers["Authorization"];
    }

    // Explicitly remove channelId as it might trigger 403 Forbidden
    delete headers["channelid"];
    delete headers["channelId"];

    console.log("Final Headers for Request:", JSON.stringify(headers));

    const response = await fetch(url, {
        method: "POST",
        headers: headers,
        body: JSON.stringify(body),
        credentials: 'omit'
    });

    console.log(`Response Status: ${response.status}`);

    if (response.status === 401) {
        // Try to read body if possible
        try {
            const errText = await response.text();
            console.error("401 Unauthorized Body:", errText);
        } catch (e) { }

        stopMonitoring();
        chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icon48.png',
            title: 'Oturum Süresi Doldu',
            message: 'Lütfen TCDD bilet sayfasını yenileyerek oturumunuzu tazeleyin.'
        });
        throw new Error("Unauthorized");
    }

    if (!response.ok) {
        let errorMsg = response.statusText;
        try {
            const errData = await response.json();
            if (errData && errData.message) {
                errorMsg = errData.message;
            }
        } catch (e) { }
        throw new Error(errorMsg);
    }
    return response.json();
}

async function notifyAndAct(config, seferId, foundSeats, targetTime) {
    // Notify User
    const seatLabels = foundSeats.map(s => `${s.vagon}.Vagon ${s.seat}`).join(" & ");
    chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icon48.png',
        title: 'Bilet Bulundu!',
        message: `Koltuklar: ${seatLabels}. TCDD sekmesi açılıyor.`
    });

    // Find or Open TCDD Tab
    const tabs = await chrome.tabs.query({ url: "*://ebilet.tcddtasimacilik.gov.tr/*" });
    let tabId;
    if (tabs.length > 0) {
        tabId = tabs[0].id;
        await chrome.tabs.update(tabId, { active: true });
    } else {
        const tab = await chrome.tabs.create({ url: "https://ebilet.tcddtasimacilik.gov.tr/" });
        tabId = tab.id;
        // Wait for load
        await new Promise(r => setTimeout(r, 5000));
    }

    // Inject Script to Automate
    // Note: We need to pass the parameters
    chrome.scripting.executeScript({
        target: { tabId: tabId },
        func: automateBooking,
        args: [{ ...config, targetSeats: foundSeats, targetTime }]
    });
}

// this function runs IN THE PAGE context
async function automateBooking(config) {
    const { targetSeats, targetTime } = config;
    console.log("Automation started with config:", config, "Target Seats:", targetSeats, "Target Time:", targetTime);

    // Ensure we use the specific train time found by the monitor
    config.time = targetTime || config.time || (config.times ? config.times[0] : "");

    const selectors = {
        fromInput: "#fromTrainInput",
        toInput: "#toTrainInput",
        dateInput: "input[placeholder='GidişTarihi']",
        searchBtn: "#searchSeferButton",
        passengerDropdown: "input[placeholder='Yolcu Sayısı'], input[selenium-test='passenger']",
        passengerIncrementBtn: ".passenger-item-container:first-child .p-inputnumber-button-up, .p-inputnumber-button-up",
        trainRow: (time) => `button[id^='gidis'][id$='btn']`, // We'll filter this by time in code
        selectBtn: ".btn-danger", // "Seçin" button
        continueBtn: ".btnContinue",
        vagonButton: "button.btnWagon, .wagonMap button, button.vagonText",
        seatCheckbox: (no) => `input.ui-wagon-item-checkbox[value='${no}'], input[id*='${no}'], label[for*='${no}'], [data-seat-no='${no}']`
    };

    const waitFor = (selector, timeout = 10000) => {
        return new Promise((resolve, reject) => {
            const el = document.querySelector(selector);
            if (el) return resolve(el);
            const observer = new MutationObserver(() => {
                const target = document.querySelector(selector);
                if (target) {
                    observer.disconnect();
                    resolve(target);
                }
            });
            observer.observe(document.body, { childList: true, subtree: true });
            setTimeout(() => {
                observer.disconnect();
                reject(new Error("Timeout waiting for " + selector));
            }, timeout);
        });
    };

    const sleep = ms => new Promise(r => setTimeout(r, ms));

    const fillStation = async (inputSelector, value) => {
        console.log(`Filling station: ${value} into ${inputSelector}`);
        const input = await waitFor(inputSelector);

        // Wait if disabled (especially for 'To' input)
        let attempts = 0;
        while (input.disabled && attempts < 50) {
            await sleep(100);
            attempts++;
        }

        input.focus();
        input.value = ""; // Clear first
        input.dispatchEvent(new Event('input', { bubbles: true }));

        // Type character by character to trigger search
        for (const char of value) {
            input.value += char;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new KeyboardEvent('keydown', { key: char, bubbles: true }));
            await sleep(5);
        }

        input.dispatchEvent(new Event('change', { bubbles: true }));

        // Optimize wait: check for dropdown items or timeout fast
        try { await waitFor('.dropdown-item.station', 100); } catch (e) { }
        await sleep(100);

        // User suggested: Press ArrowDown then Enter to select from autocomplete
        console.log(`Sending ArrowDown and Enter to ${inputSelector}`);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 40, bubbles: true }));
        await sleep(100);
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true }));
        await sleep(50);

        // TCDD site uses .dropdown-item.station buttons - Backup click if Enter didn't select it
        const items = Array.from(document.querySelectorAll('.dropdown-item.station')).filter(el => {
            const loc = el.querySelector('.textLocation');
            const text = (loc ? loc.innerText : el.innerText).toUpperCase();
            // Match the station name
            return text.includes(value.toUpperCase()) && el.offsetParent !== null;
        });

        if (items.length > 0) {
            console.log(`Clicking dropdown item for ${value} as fallback/confirmation`);
            items[0].click();
            await sleep(200);
        }
    };

    try {
        // Step 1: Search Form
        let fromEl = document.querySelector(selectors.fromInput);
        if (!fromEl) {
            // Check if we are already on results page
            const resultsCheck = document.querySelector(selectors.continueBtn) || document.querySelector("button[id^='gidis']");
            if (resultsCheck) {
                console.log("Already on results page, skipping search form.");
            } else {
                alert("Ana sayfada değilsiniz veya form bulunamadı. Lütfen TCDD anasayfasına gidin.");
                return;
            }
        } else {
            console.log("Filling search form...");
            await fillStation(selectors.fromInput, config.departure);
            await fillStation(selectors.toInput, config.arrival);

            const dateEl = document.querySelector(selectors.dateInput);
            if (dateEl) {
                console.log(`Selecting date with UI calendar... target: ${config.simpleDate}`);

                const [targetDayStr, targetMonthStr, targetYearStr] = config.simpleDate.split('.');
                const targetDayInt = parseInt(targetDayStr, 10);
                const targetMonthInt = parseInt(targetMonthStr, 10);
                const targetYearInt = parseInt(targetYearStr, 10);

                dateEl.focus();
                dateEl.click();
                await sleep(200);

                let currentVal = dateEl.value;
                let currentMonth = new Date().getMonth() + 1;
                let currentYear = new Date().getFullYear();

                if (currentVal && currentVal.includes('.')) {
                    const parts = currentVal.split('.');
                    if (parts.length === 3) {
                        currentMonth = parseInt(parts[1], 10);
                        currentYear = parseInt(parts[2], 10);
                    }
                }

                let diffMonths = (targetYearInt - currentYear) * 12 + (targetMonthInt - currentMonth);
                console.log(`Calendar diff: ${diffMonths} months. Current: ${currentMonth}. Target: ${targetMonthInt}`);

                while (diffMonths > 0) {
                    const nextBtn = document.querySelector('.calendar-table th.next, .ui-datepicker-next, .p-datepicker-next');
                    if (nextBtn) {
                        nextBtn.click();
                        await sleep(200);
                    } else break;
                    diffMonths--;
                }
                while (diffMonths < 0) {
                    const prevBtn = document.querySelector('.calendar-table th.prev, .ui-datepicker-prev, .p-datepicker-prev');
                    if (prevBtn) {
                        prevBtn.click();
                        await sleep(200);
                    } else break;
                    diffMonths++;
                }

                await sleep(200);

                const calendarTables = document.querySelectorAll('.calendar-table');
                let daySelected = false;

                let dayElements = [];
                if (calendarTables.length > 0) {
                    dayElements = Array.from(calendarTables[0].querySelectorAll('span, td'));
                } else {
                    dayElements = Array.from(document.querySelectorAll('.ui-datepicker-calendar td, .ui-datepicker-calendar span, .p-datepicker-calendar td, .p-datepicker-calendar span, .datepicker-days td, .datepicker-days span'));
                }

                const dayToClick = dayElements.find(el => {
                    if (el.textContent.trim() !== targetDayInt.toString()) return false;

                    const invalidClasses = ['p-datepicker-other-month', 'ui-datepicker-other-month', 'old', 'new', 'off', 'p-disabled', 'disabled'];
                    if (invalidClasses.some(c => el.classList.contains(c) || el.closest('.' + c))) return false;

                    if (el.offsetParent === null) return false;

                    return true;
                });

                if (dayToClick) {
                    dayToClick.click();
                    daySelected = true;
                }

                if (!daySelected) {
                    console.warn("Could not click day in UI! Forcing input value.");
                    dateEl.removeAttribute('readonly');
                    dateEl.value = config.simpleDate;
                    dateEl.dispatchEvent(new Event('input', { bubbles: true }));
                    dateEl.dispatchEvent(new Event('change', { bubbles: true }));
                }

                await sleep(100);
                document.body.click();
            }

            // Handle Passenger Count (if > 1)
            const targetPassengerCount = parseInt(config.passengerCount, 10) || 1;
            if (targetPassengerCount > 1) {
                const passDropdown = document.querySelector(selectors.passengerDropdown);
                if (passDropdown) {
                    console.log(`Setting passenger count to ${targetPassengerCount}. Opening dropdown...`);
                    // Robust click for dropdown
                    passDropdown.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
                    passDropdown.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                    passDropdown.click();
                    passDropdown.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                    passDropdown.dispatchEvent(new Event('click', { bubbles: true }));
                    await sleep(400);

                    // Find the increment button using a loop (wait for animation/render)
                    let adultIncrementBtn = null;
                    for (let k = 0; k < 15; k++) {
                        // Based on user snippet, the + button is .btn-icon-add or button[aria-label='btnAdd']
                        const incrementBtns = document.querySelectorAll(".btn-icon-add, button[aria-label='btnAdd']");
                        if (incrementBtns.length > 0) {
                            // Find the one that's currently visible
                            const visibleBtn = Array.from(incrementBtns).find(btn => btn.offsetParent !== null) || incrementBtns[0];
                            adultIncrementBtn = visibleBtn;
                            break;
                        }
                        await sleep(200);
                    }

                    if (adultIncrementBtn) {
                        for (let clickCount = 1; clickCount < targetPassengerCount; clickCount++) {
                            adultIncrementBtn.focus();
                            adultIncrementBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
                            adultIncrementBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                            adultIncrementBtn.click();
                            adultIncrementBtn.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
                            adultIncrementBtn.dispatchEvent(new Event('click', { bubbles: true }));
                            await sleep(250);
                        }

                        // Try to aggressively set the input value just in case Vue requires it
                        const quantityInput = adultIncrementBtn.parentElement ? adultIncrementBtn.parentElement.querySelector("input[name='quantity']") : null;
                        if (quantityInput) {
                            quantityInput.value = targetPassengerCount;
                            quantityInput.dispatchEvent(new Event('input', { bubbles: true }));
                            quantityInput.dispatchEvent(new Event('change', { bubbles: true }));
                        }

                        console.log("Incremented passenger. Looking for 'Uygula' button...");
                        // Click the "Uygula" (Apply) button
                        const applyBtn = document.querySelector("button[selenium-test='passenger-btn'], .passengerBtn .btn-primary");
                        if (applyBtn) {
                            applyBtn.focus();
                            applyBtn.click();
                            applyBtn.dispatchEvent(new Event('click', { bubbles: true }));
                        } else {
                            console.warn("Could not find 'Uygula' button. Trying document click.");
                            document.body.click();
                        }
                    } else {
                        console.warn("Could not find increment buttons (.btn-icon-add) inside passenger popover after waiting.");
                        document.body.click(); // Close if failed
                    }

                    await sleep(400); // Give time for popover to close and dom to update
                } else {
                    console.warn("Passenger dropdown element not found.");
                }
            }

            const searchBtn = document.querySelector(selectors.searchBtn);
            if (searchBtn) {
                console.log("Clicking Search Button...");

                searchBtn.click();
                // Wait for the results page to start loading and old results to clear
                await sleep(500);
            } else {
                throw new Error("Arama butonu bulunamadı.");
            }
        }

        // Step 2: Select Train in Results
        console.log("Waiting for results...");
        await waitFor("button[id^='gidis']", 20000);
        await sleep(500); // Wait for full render

        const trainButtons = Array.from(document.querySelectorAll("button[id^='gidis'][id$='btn']"));
        let targetButton = null;

        console.log(`Searching for train at ${config.time}...`);
        for (const btn of trainButtons) {
            const timeEl = btn.querySelector('time');
            const btnText = btn.innerText;
            if ((timeEl && timeEl.innerText.includes(config.time)) || btnText.includes(config.time)) {
                targetButton = btn;
                break;
            }
        }

        if (targetButton) {
            console.log("Found train button, clicking to expand...");
            targetButton.click();
            await sleep(50);

            // TCDD results page expands a section containing vagon types and a "Seçin" button
            const expandedAreaId = targetButton.getAttribute('data-target') || targetButton.id.replace('btn', '');
            const expandedArea = document.querySelector(expandedAreaId) || targetButton.closest('.card').querySelector('.collapse');

            if (expandedArea) {
                // Step 2.1: Select Vagon Type (Economy/Business etc.)
                const vagonTypeButtons = Array.from(expandedArea.querySelectorAll('button.btnTicketType'));
                const allowed = config.allowedClasses || {};

                let vagonSelected = false;
                for (const vBtn of vagonTypeButtons) {
                    const typeText = vBtn.innerText.toUpperCase();
                    // Match against allowed classes (e.g. "EKONOMİ", "BUSINESS"/"BUSİNESS")
                    const isAllowed = Object.keys(allowed).some(cls =>
                        allowed[cls] === true &&
                        (typeText.includes(cls.toUpperCase()) || cls.toUpperCase().includes(typeText.replace('İ', 'I')))
                    );

                    if (isAllowed && !vBtn.classList.contains('disabled')) {
                        console.log(`Selecting vagon type: ${typeText}`);
                        vBtn.click();
                        vagonSelected = true;
                        await sleep(50);
                        break;
                    }
                }

                if (!vagonSelected && vagonTypeButtons.length > 0) {
                    console.warn("None of the allowed classes were selectable or found, proceeding with default.");
                }

                // Step 2.2: Click "Seçin" button
                const selectBtn = expandedArea.querySelector('button.btn-danger') || await waitFor(selectors.selectBtn);
                if (selectBtn) {
                    console.log("Clicking 'Seçin' button...");
                    selectBtn.click();
                    await sleep(300);
                }
            }

            // Step 2.3: Look for "Devam Et" button to move to seat selection
            try {
                const continueBtn = await waitFor(selectors.continueBtn, 5000);
                console.log("Clicking Continue button...");
                continueBtn.click();
            } catch (e) {
                console.warn("Continue button not found immediately, might be on next page or handled.");
            }
        } else {
            throw new Error(`Saat ${config.time} için uygun sefer bulunamadı.`);
        }

        // Step 3: Seat Selection Page
        console.log(`Waiting for seat selection page...`);
        try {
            await waitFor(selectors.vagonButton, 20000);
        } catch (e) {
            console.warn("Vagon butonları standart seçiciyle bulunamadı, alternatif aranıyor...");
            await sleep(5000);
        }
        await sleep(1500); // Give extra time for layout to stabilize

        // --- LOOP OVER TARGET SEATS ---
        for (let i = 0; i < targetSeats.length; i++) {
            const currentSeatTarget = targetSeats[i];
            const vagonNo = currentSeatTarget.vagon;
            const koltukNo = currentSeatTarget.seat;
            const currentGender = (i === 0) ? config.gender : config.gender2;

            console.log(`--- Processing Seat ${i + 1}/${targetSeats.length}: Vagon ${vagonNo}, Koltuk ${koltukNo} ---`);

            // Select Vagon
            const vagonButtons = Array.from(document.querySelectorAll(selectors.vagonButton));
            let vagonBtnFound = false;

            for (const b of vagonButtons) {
                const bText = b.textContent.trim().toUpperCase();
                const target = vagonNo.toString().toUpperCase();

                const isMatch = bText === target ||
                    bText.startsWith(target + ".") ||
                    bText.startsWith(target + " ") ||
                    bText.includes(target + ". VAGON");

                if (isMatch) {
                    console.log(`MATCH FOUND! Clicking Vagon button: ${bText}`);
                    b.click();
                    vagonBtnFound = true;
                    break;
                }
            }

            if (!vagonBtnFound && vagonButtons.length > 0) {
                console.warn(`Vagon ${vagonNo} tam olarak bulunamadı.`);
                const fallback = vagonButtons.find(b => b.textContent.includes(vagonNo.toString()));
                if (fallback) {
                    fallback.click();
                    vagonBtnFound = true;
                } else {
                    vagonButtons[0].click();
                }
            }

            await sleep(800); // Wait for wagon map to load/switch

            // Select Seat
            console.log(`Attempting to select seat: ${koltukNo}`);

            const findSeatElement = (seatNo) => {
                const noLower = seatNo.toLowerCase();
                const seatNumberDivs = Array.from(document.querySelectorAll('.seatNumber'));
                const matchingSeatDiv = seatNumberDivs.find(div => div.textContent.trim().toLowerCase() === noLower);
                if (matchingSeatDiv) return matchingSeatDiv.closest('.seatMapClick');

                const input = document.querySelector(selectors.seatCheckbox(seatNo));
                if (input) return input.closest('.seatMapClick') || input;

                return null;
            };

            const isSeatSelected = () => {
                const checkedInput = document.querySelector(`input[name='seatIds'][value='${koltukNo}']:checked, input.ui-wagon-item-checkbox[value='${koltukNo}']:checked`);
                const popoverBody = document.querySelector(".popover-body");
                const isPopoverVisible = popoverBody && popoverBody.offsetParent !== null;
                return !!checkedInput || isPopoverVisible;
            };

            let seatEl = findSeatElement(koltukNo);
            let selectionSuccess = false;

            if (seatEl) {
                console.log(`Found element for ${koltukNo}, clicking...`);
                seatEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
                seatEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
                seatEl.click();
                seatEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

                await sleep(400); // Wait for gender popover

                if (isSeatSelected()) {
                    console.log(`Seat ${koltukNo} successfully selected or opened popover.`);
                    selectionSuccess = true;
                } else {
                    console.warn(`Click on ${koltukNo} did not result in selection.`);
                }
            } else {
                console.warn(`Specific seat element for ${koltukNo} not found.`);
            }

            if (!selectionSuccess) {
                alert(`Otomasyon: İstenen koltuk (${koltukNo}) seçilemedi! Manuel devam edin.`);
                return; // Stop processing further seats
            }

            // Select Gender
            if (currentGender) {
                console.log("Handling gender selection for:", currentGender);
                await sleep(200);

                const isWomen = currentGender === "Kadın" || currentGender === "W";
                try {
                    let genderBtn = null;
                    for (let k = 0; k < 15; k++) {
                        const btns = document.querySelectorAll(".popover-body .popoverBtn");
                        if (btns.length >= 2) {
                            genderBtn = isWomen ? btns[0] : btns[1];
                            break;
                        }
                        await sleep(200);
                    }

                    if (genderBtn) {
                        console.log(`Gender button found for seat ${koltukNo}. Clicking...`);
                        genderBtn.click();
                        await sleep(300); // Wait for popover to close
                    } else {
                        console.warn(`Gender button not found for seat ${koltukNo}.`);
                    }

                } catch (err) {
                    console.error("Error selecting gender:", err);
                }
            }
        } // End of Seats Loop


        // Final Success Message
        console.log("Booking automation completed successfully.");
        // Play sound or notification if possible (in context usually not allowed, but alert works)
        // We use a non-blocking notification approach primarily, but alert stops the user to pay attention

        // Check if there is a confirm button or if the user just needs to pay
        // alert("Bilet seçildi! Ödeme adımına geçebilirsiniz.");

        // Create a visual indicator on the page
        const overlay = document.createElement('div');
        overlay.style.position = 'fixed';
        overlay.style.top = '20px';
        overlay.style.right = '20px';
        overlay.style.backgroundColor = '#4CAF50';
        overlay.style.color = 'white';
        overlay.style.padding = '20px';
        overlay.style.zIndex = '99999';
        overlay.style.fontSize = '16px';
        overlay.style.borderRadius = '5px';
        overlay.style.boxShadow = '0 4px 6px rgba(0,0,0,0.1)';
        overlay.innerText = "BİLETLER SEÇİLDİ! Lütfen Ödeme Yapın.";
        document.body.appendChild(overlay);
        const logSeatLabels = targetSeats.map(s => s.seat).join(" ve ");
        chrome.runtime.sendMessage({ action: "LOG", message: "Koltuklar (" + logSeatLabels + ") başarıyla seçildi. Ödeme bekleniyor." }).catch(() => { });

        // Trigger Booking Success Action (Ends Trial)
        chrome.runtime.sendMessage({ action: "BOOKING_SUCCESS" }).catch(() => { });

        // Remove after 5 seconds
        setTimeout(() => {
            if (overlay && overlay.parentNode) {
                overlay.parentNode.removeChild(overlay);
            }
        }, 5000);

    } catch (e) {
        console.error("Automation error:", e);
        alert("Otomasyon sırasında hata: " + e.message);
    }
}

async function fetchStations() {
    console.log("Fetching stations from API...");

    try {
        const response = await fetch("https://cdn-api-prod-ytp.tcddtasimacilik.gov.tr/datas/stations.json?environment=dev&userId=1", {
            method: "GET"
        });

        if (!response.ok) {
            throw new Error(`Station fetch failed: ${response.status}`);
        }

        const data = await response.json();

        if (Array.isArray(data)) {
            return data;
        } else if (data && data.stations) {
            return data.stations;
        } else {
            throw new Error("Invalid station data structure");
        }
    } catch (error) {
        console.error("Station fetch error:", error);
        throw error;
    }
}
