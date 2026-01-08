importScripts('nacl.min.js');

const LICENSE_API_URL = "http://localhost:3000";
const LICENSE_PUBLIC_KEY = "/2Lnzw2Vz6Ieu5Hc9wiH2cmQa99Jv4xPTu9y4yEid7A=";

let monitoringInterval = null;
let currentConfig = null;
let isChecking = false;
let cachedTrains = null;

// LICENSE & USAGE STATE
const FREE_LIMIT_MINUTES = 60;
const FREE_LIMIT_MS = FREE_LIMIT_MINUTES * 60 * 1000;

// Internal state structure
let licenseState = {
    _u_p_s: false, // obfuscated 'isPro'
    licenseKey: null,
    totalUsage: 0,      // Lifetime usage in ms
    bookingCount: 0     // Lifetime successful bookings
};

// Listen for network requests to capture the Authorization token
chrome.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
        const authHeader = details.requestHeaders.find(h => h.name.toLowerCase() === 'authorization');
        if (authHeader) {
            // Store ALL headers to ensure we mimic the browser request exactly (needed for unit-id etc.)
            const headers = {};
            details.requestHeaders.forEach(h => {
                // Filter out unsafe headers that browser might reject or auto-fill
                if (!['content-length', 'host', 'connection', 'origin', 'referer', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user', 'sec-fetch-dest', 'accept-encoding'].includes(h.name.toLowerCase())) {
                    headers[h.name] = h.value;
                }
            });

            chrome.storage.local.set({
                'authToken': authHeader.value,
                'apiHeaders': headers
            }, () => {
                console.log('Auth token and headers captured.');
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
    } else if (request.action === "VERIFY_LICENSE") {
        activateLicense(request.key).then(res => sendResponse(res));
        return true;
    } else if (request.action === "GET_LICENSE_STATUS") {
        sendResponse({
            isPro: licenseState._u_p_s,
            totalUsage: licenseState.totalUsage,
            bookingCount: licenseState.bookingCount,
            licenseKey: licenseState.licenseKey
        });
    } else if (request.action === "BOOKING_SUCCESS") {
        console.log("Booking success reported. Incrementing count.");
        licenseState.bookingCount = (licenseState.bookingCount || 0) + 1;
        chrome.storage.local.set({ licenseData: licenseState });

        if (!licenseState._u_p_s && licenseState.bookingCount >= 1) {
            stopMonitoring();
            chrome.notifications.create({
                type: 'basic',
                iconUrl: 'icon48.png',
                title: 'Deneme Hakkı Doldu',
                message: 'Ücretsiz deneme hakkınızı (1 Başarılı İşlem) kullandınız. Sınırsız kullanım için lütfen lisans alınız.'
            });
        }
    }
});

function checkUsageLimit() {
    // Check obfuscated pro flag
    if (licenseState._u_p_s) return true;

    // 1. Check Booking Limit (Max 1)
    if (licenseState.bookingCount >= 1) {
        console.warn("Trial limit reached: Max bookings used.");
        stopMonitoring();
        chrome.runtime.sendMessage({ action: "LIMIT_REACHED", reason: "booking" }).catch(() => { });
        return false;
    }

    // 2. Check Time Limit (Max 10 mins TOTAL)
    // Increment usage
    licenseState.totalUsage = (licenseState.totalUsage || 0) + 1000;

    // Persist state
    chrome.storage.local.set({ licenseData: licenseState });

    if (licenseState.totalUsage > FREE_LIMIT_MS) {
        console.warn("Trial limit reached: Max time used.");
        stopMonitoring();

        chrome.notifications.create({
            type: 'basic',
            iconUrl: 'icon48.png',
            title: 'Deneme Süresi Doldu',
            message: 'Ücretsiz deneme süreniz (Toplam 1 Saat) doldu. Sınırsız kullanım için lütfen lisans alınız.'
        });

        chrome.runtime.sendMessage({ action: "LIMIT_REACHED", reason: "time" }).catch(() => { });
        return false;
    }
    return true;
}

// --- FINGERPRINTING & HARDWARE ID ---
async function createOffscreen() {
    if (await chrome.offscreen.hasDocument()) return;
    await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['DOM_SCRAPING'],
        justification: 'Generating device fingerprint for license verification'
    });
}

async function closeOffscreen() {
    if (await chrome.offscreen.hasDocument()) {
        await chrome.offscreen.closeDocument();
    }
}

async function getHardwareId() {
    // 1. Try Memory/Local Cache to avoid frequent fingerprinting
    if (licenseState.cachedHwId) return licenseState.cachedHwId;

    const data = await chrome.storage.local.get("hardwareId");
    // If we have a stored ID that LOOKS like a legacy random ID (starts with "device-"), 
    // we want to migrate to the new Fingerprint ID unless the user is already licensed with it.
    // However, user specifically asked for "Shared ID", so we should FORCE regeneration 
    // if the current ID is the random fallback. But to avoid breaking existing valid license sessions:
    // Strategies:
    // A) If license is VALID, keep using stored ID? No, user wants shared ID.
    // B) Always try to generate fingerprint.

    // Let's implement robust fingerprint generation.
    try {
        await createOffscreen();
        const response = await chrome.runtime.sendMessage({ action: 'GET_FINGERPRINT' });
        await closeOffscreen(); // Cleanup

        if (response && response.fingerprint) {
            const fpId = "fp-" + response.fingerprint.substring(0, 16); // Shorten for readability

            // Save for cache
            licenseState.cachedHwId = fpId;

            // Persist (just for lookup consistency, though it's deterministic)
            await chrome.storage.local.set({ hardwareId: fpId });
            return fpId;
        }
    } catch (e) {
        console.error("Fingerprint generation failed:", e);
    }

    // Fallback: Use stored random ID or create new one
    // This happens if offscreen API fails or something blocks it
    if (data.hardwareId) return data.hardwareId;

    const newId = 'device-' + Math.random().toString(36).substr(2, 9) + '-' + Date.now();
    await chrome.storage.local.set({ hardwareId: newId });
    return newId;
}

// Base64 to Uint8Array helper
function base64ToUint8Array(base64) {
    const binary_string = atob(base64);
    const len = binary_string.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binary_string.charCodeAt(i);
    }
    return bytes;
}

// String to Uint8Array helper (UTF-8)
function stringToUint8Array(str) {
    return new TextEncoder().encode(str);
}

async function activateLicense(key) {
    console.log("Verifying license with server...");

    try {
        const hardwareId = await getHardwareId();
        const payload = {
            licenseKey: key,
            hardwareId: hardwareId
        };

        const response = await fetch(`${LICENSE_API_URL}/api/license/verify`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify(payload)
        });

        const resData = await response.json();

        if (!resData.success) {
            return { success: false, error: resData.error || "Lisans doğrulama başarısız." };
        }

        // Verify Signature
        // The server should sign the JSON string of the 'data' object.
        // NOTE: Exact JSON stringification match is required. 
        // Ideally server sends the raw string payload that was signed. 
        // Assuming server signs JSON.stringify(resData.data).

        // If you haven't set the public key yet, we skip verification or fail
        if (LICENSE_PUBLIC_KEY === "INSERT_PUBLIC_KEY_HERE") {
            console.warn("Public Key not set. Skipping signature verification (INSECURE).");
            // Update state anyway for testing
            licenseState._u_p_s = (resData.data.status === 'VALID');
            licenseState.licenseKey = resData.data.licenseKey;
            await chrome.storage.local.set({ licenseData: licenseState });
            return { success: true, warning: "Signature check skipped: Missing Public Key" };
        }

        const signatureBytes = base64ToUint8Array(resData.signature);
        const dataString = JSON.stringify(resData.data);
        const messageBytes = stringToUint8Array(dataString);
        const publicKeyBytes = base64ToUint8Array(LICENSE_PUBLIC_KEY);

        const verified = nacl.sign.detached.verify(messageBytes, signatureBytes, publicKeyBytes);

        if (!verified) {
            console.error("Signature verification failed!");
            return { success: false, error: "Güvenlik doğrulaması başarısız (İmza Hatası)." };
        }

        if (resData.data.status === 'VALID') {
            licenseState._u_p_s = true;
            licenseState.licenseKey = resData.data.licenseKey;

            // Store Signed Data and Signature for Tamper Proofing
            const secureStorage = {
                licenseData: licenseState,
                signedData: resData.data, // The raw object that was signed
                signature: resData.signature
            };

            await chrome.storage.local.set(secureStorage);
            return { success: true };
        } else {
            return { success: false, error: "Lisans geçersiz veya süresi dolmuş." };
        }

    } catch (err) {
        console.error("License activation error:", err);
        return { success: false, error: "Sunucu bağlantı hatası." };
    }
}

// Load state on startup
chrome.storage.local.get(['monitoringConfig', 'isMonitoring', 'licenseData', 'signedData', 'signature'], async (data) => {
    if (data.licenseData) {
        licenseState = { ...licenseState, ...data.licenseData };
    }

    // TAMPER CHECK: Verify Signature on Startup
    // If public key is set, we must verify that the stored license is valid for THIS device
    if (LICENSE_PUBLIC_KEY !== "/2Lnzw2Vz6Ieu5Hc9wiH2cmQa99Jv4xPTu9y4yEid7A=" && data.signedData && data.signature) {
        try {
            const currentHwId = await getHardwareId();

            // Re-construct the message that was signed
            const dataString = JSON.stringify(data.signedData);
            const messageBytes = stringToUint8Array(dataString);
            const signatureBytes = base64ToUint8Array(data.signature);
            const publicKeyBytes = base64ToUint8Array(LICENSE_PUBLIC_KEY);

            const verified = nacl.sign.detached.verify(messageBytes, signatureBytes, publicKeyBytes);

            // Also check if hardwareId in the signed data matches current device
            // This prevents copying chrome.storage from one valid PC to another
            const hwIdMatch = (data.signedData.hardwareId === currentHwId);

            if (!verified || !hwIdMatch) {
                console.warn("SECURITY ALERT: Stored license signature is INVALID or HW ID Mismatch! Resetting license.");
                licenseState._u_p_s = false;
                licenseState.licenseKey = null;
                // Remove invalid data
                chrome.storage.local.set({ licenseData: licenseState });
            } else {
                console.log("License signature verified successfully.");
            }
        } catch (e) {
            console.error("Signature verification error on startup:", e);
            // Default to safe state if check fails
            licenseState._u_p_s = false;
        }
    } else if (licenseState._u_p_s && LICENSE_PUBLIC_KEY !== "/2Lnzw2Vz6Ieu5Hc9wiH2cmQa99Jv4xPTu9y4yEid7A=") {
        // If we say we are PRO but have no signature to prove it (and we have a real key configured), revoke it.
        // This handles simple 'edit local storage' attacks where user just adds licenseData but no signature.
        console.warn("SECURITY ALERT: Pro status found without valid signature. Resetting.");
        licenseState._u_p_s = false;
        licenseState.licenseKey = null;
        chrome.storage.local.set({ licenseData: licenseState });
    }

    if (data.isMonitoring && data.monitoringConfig) {
        startMonitoring(data.monitoringConfig);
    }
});

function startMonitoring(config) {
    if (monitoringInterval) clearInterval(monitoringInterval);
    currentConfig = config;
    cachedTrains = null;

    // Daily logic handles resets in checkUsageLimit(), no need to reset here manually.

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

    // LICENSE CHECK
    if (!checkUsageLimit()) return;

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
                    let foundVagon = null;
                    let foundSeat = null;
                    let foundTrainCarId = null;

                    // Iterate over wagons in the response
                    for (let i = 0; i < seatMapData.seatMaps.length; i++) {
                        const wagon = seatMapData.seatMaps[i];
                        // User Logic: Check if availableSeatCount > 0
                        if (wagon.availableSeatCount > 0) {
                            // Get all sellable seats in this wagon
                            const allSeats = wagon.seatPrices || [];
                            // Get occupied/allocated seats
                            const occupiedSeats = wagon.allocationSeats || [];

                            // Filter: Purchasable = All - Occupied
                            const purchasableSeats = allSeats.filter(seat => {
                                // Check if this seat number exists in occupied list
                                const isOccupied = occupiedSeats.some(occ => occ.seatNumber === seat.seatNumber);
                                return !isOccupied;
                            });

                            if (purchasableSeats.length > 0) {
                                const vagonInfo = wagon.wagonNo || (i + 1);
                                console.log(`[${targetTrain.name} - ${vagonInfo}. Vagon] Purchasable Seats:`, JSON.stringify(purchasableSeats));
                                // Now filter by User Allowed Ticket Types (Classes)
                                const allowedClasses = currentConfig.allowedClasses || {};
                                console.log("Allowed Classes for Check:", JSON.stringify(allowedClasses));

                                const validSeat = purchasableSeats.find(seat => {
                                    // 1. Direct ID Match (New Logic)
                                    for (const key in allowedClasses) {
                                        const val = allowedClasses[key];
                                        if (val && typeof val === 'object' && val.checked && val.id === seat.cabinClassId) {
                                            return true;
                                        }
                                    }

                                    // 2. Fallback: Name Match (Old Logic)
                                    const classInfo = bookingClasses.find(bc => bc.cabinClass && bc.cabinClass.id === seat.cabinClassId);
                                    if (classInfo) {
                                        const val = allowedClasses[classInfo.name];
                                        if (val === true) return true; // Legacy boolean
                                        if (val && typeof val === 'object' && val.checked) return true; // New object match by name
                                    }
                                    return false;
                                });

                                if (validSeat) {
                                    // Found a valid match!
                                    // Wagon numbering logic: user said trainIndex 0 -> 1. vagon.
                                    // But usually wagon.wagonNo is available. Use it if present, else fallback.
                                    foundVagon = wagon.wagonNo || (i + 1).toString();
                                    foundSeat = validSeat.seatNumber;
                                    foundTrainCarId = wagon.trainCarId; // User said trainCarId is here

                                    console.log(`FOUND SPECIFIC SEAT: Vagon ${foundVagon}, Seat ${foundSeat}, ClassId: ${validSeat.cabinClassId}`);
                                    break;
                                }
                            }
                        }
                    }

                    if (foundVagon && foundSeat && foundTrainCarId) {
                        const successMsg = `KOLTUK BULUNDU! ${targetTrain.name} - Vagon: ${foundVagon}, Koltuk: ${foundSeat}`;
                        console.log(`STOPPING: Proceeding with Vagon ${foundVagon}, Seat ${foundSeat}`);

                        // Send log to popup
                        chrome.runtime.sendMessage({ action: "LOG", message: successMsg }).catch(() => { });

                        const configToUse = { ...currentConfig };

                        let targetTime = "Any";
                        if (targetTrain.segments && targetTrain.segments.length > 0) {
                            const d = new Date(targetTrain.segments[0].departureTime);
                            targetTime = d.toLocaleTimeString("tr-TR", { hour: '2-digit', minute: '2-digit' });
                        }

                        stopMonitoring();

                        // Found specific seat - Stop monitoring and proceed to booking
                        console.log("Proceeding to UI automation...");

                        notifyAndAct(configToUse, targetTrain.id, foundVagon, foundSeat, targetTime);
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
        "Content-Type": "application/json",
        "Authorization": token,
        "unit-id": "3895",
        "channelId": "3"
    };

    // Force specific headers
    // headers["unit-id"] = "3895";
    // headers["channelId"] = "3";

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

    if (!response.ok) throw new Error(response.statusText);
    return response.json();
}

async function notifyAndAct(config, seferId, vagonNo, koltukNo, targetTime) {
    // Notify User
    chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icon48.png',
        title: 'Bilet Bulundu!',
        message: `Koltuk: ${koltukNo}, Vagon: ${vagonNo}. TCDD sekmesi açılıyor.`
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
        args: [{ ...config, vagonNo, koltukNo, targetTime }]
    });
}

// this function runs IN THE PAGE context
async function automateBooking(config) {
    const { vagonNo, koltukNo, targetTime } = config;
    console.log("Automation started with config:", config, "Target Time:", targetTime);

    // Ensure we use the specific train time found by the monitor
    config.time = targetTime || config.time || (config.times ? config.times[0] : "");

    const selectors = {
        fromInput: "#fromTrainInput",
        toInput: "#toTrainInput",
        dateInput: "input[placeholder='GidişTarihi']",
        searchBtn: "#searchSeferButton",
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
                console.log(`Selecting date using Datepicker UI: ${config.simpleDate}`);
                const [targetDay] = config.simpleDate.split('.'); // Get "05" from "05.01.2026"
                const dayInt = parseInt(targetDay, 10).toString();

                dateEl.focus();
                dateEl.click(); // Open Datepicker
                await sleep(100);

                // Find the day in the calendar grid (handles multiple months if visible)
                const calendarTables = document.querySelectorAll('.calendar-table');
                let daySelected = false;

                if (calendarTables.length > 0) {
                    // Usually the first calendar is the current/target month if we just opened it
                    const firstCalendar = calendarTables[0];
                    const dayElements = Array.from(firstCalendar.querySelectorAll('span, td'));

                    // Filter for the exact day number. We avoid 'next-month' or 'prev-month' classes if present
                    const dayToClick = dayElements.find(el =>
                        el.textContent.trim() === dayInt &&
                        !el.classList.contains('off') && // commonly used for other month days
                        el.offsetParent !== null
                    );

                    if (dayToClick) {
                        console.log(`Clicking day ${dayInt} in calendar.`);
                        dayToClick.click();
                        daySelected = true;
                    }
                }

                if (!daySelected) {
                    console.warn("Could not find day in datepicker, falling back to basic value set.");
                    dateEl.value = config.simpleDate;
                    dateEl.dispatchEvent(new Event('input', { bubbles: true }));
                    dateEl.dispatchEvent(new Event('change', { bubbles: true }));
                }

                await sleep(100);
                document.body.click(); // Ensure overlay is closed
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
        console.log(`Waiting for seat selection page... Target: Vagon ${vagonNo}, Seat ${koltukNo}`);
        try {
            // Try to wait for any of the vagon buttons to appear
            await waitFor(selectors.vagonButton, 20000);
        } catch (e) {
            console.warn("Vagon butonları standart seçiciyle bulunamadı, alternatif aranıyor...");
            // Manual fallback wait if the specific selector fails
            await sleep(5000);
        }
        await sleep(1500); // Give extra time for layout to stabilize

        // Select Vagon
        const vagonButtons = Array.from(document.querySelectorAll(selectors.vagonButton));
        let vagonBtnFound = false;
        console.log(`Looking for Vagon: ${vagonNo} among ${vagonButtons.length} buttons`);

        for (const b of vagonButtons) {
            const bText = b.textContent.trim().toUpperCase();
            const target = vagonNo.toString().toUpperCase();

            // Match "2" with "2. VAGON" or "2.VAGON" or exact match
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
            console.warn(`Vagon ${vagonNo} tam olarak bulunamadı. Metinler:`, vagonButtons.map(b => b.textContent.trim()));
            // Try fallback: click by index if vagonNo is small and button text contains it
            const fallback = vagonButtons.find(b => b.textContent.includes(vagonNo.toString()));
            if (fallback) {
                console.log("Using non-exact fallback for vagon selection...");
                fallback.click();
                vagonBtnFound = true;
            } else {
                console.log("Falling back to first wagon.");
                vagonButtons[0].click();
            }
        }

        await sleep(500);

        // Select Seat
        console.log(`Attempting to select seat: ${koltukNo}`);

        const findSeatElement = (seatNo) => {
            const noLower = seatNo.toLowerCase();
            // Strategy 1: seatNumber div
            const seatNumberDivs = Array.from(document.querySelectorAll('.seatNumber'));
            const matchingSeatDiv = seatNumberDivs.find(div => div.textContent.trim().toLowerCase() === noLower);
            if (matchingSeatDiv) return matchingSeatDiv.closest('.seatMapClick');

            // Strategy 2: Checkbox/Input value
            const input = document.querySelector(selectors.seatCheckbox(seatNo));
            if (input) return input.closest('.seatMapClick') || input;

            return null;
        };

        const isSeatSelected = () => {
            // Check if any expected input is checked
            const checkedInput = document.querySelector("input[name='seatIds']:checked, input.ui-wagon-item-checkbox:checked");

            // Legacy form check
            const genderForm = document.querySelector("#cinsiyet_secimi_form");
            const isGenderFormVisible = genderForm && genderForm.offsetParent !== null;

            // New Popover check (Crucial fix)
            const popoverBody = document.querySelector(".popover-body");
            const isPopoverVisible = popoverBody && popoverBody.offsetParent !== null;

            console.log("Selection Check:", { checkedInput: !!checkedInput, isGenderFormVisible, isPopoverVisible });

            return !!checkedInput || isGenderFormVisible || isPopoverVisible;
        };

        let seatEl = findSeatElement(koltukNo);
        let selectionSuccess = false;

        if (seatEl) {
            console.log(`Found element for ${koltukNo}, clicking...`);
            // seatEl.scrollIntoView({ behavior: 'smooth', block: 'center' }); // Removed as requested
            // await sleep(500); // Removed wait

            // Robust Click
            seatEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            seatEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
            seatEl.click();
            seatEl.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

            await sleep(100); // Wait for potential network request/UI update

            if (isSeatSelected()) {
                console.log(`Seat ${koltukNo} successfully selected.`);
                selectionSuccess = true;
            } else {
                console.warn(`Click on ${koltukNo} did not result in selection. Maybe occupied.`);
            }
        } else {
            console.warn(`Specific seat element for ${koltukNo} not found.`);
        }

        // --- NO FALLBACK: Only specific seat selection is allowed ---
        // If the specific seat was not found or selectable, we stop here.

        if (!selectionSuccess) {
            alert("Otomasyon: İstenen koltuk ve diğer alternatifler seçilemedi. Lütfen manuel seçiniz.");
            return;
        }

        // Step 4: Gender Selection
        if (config.gender) {
            console.log("Handling gender selection for:", config.gender);
            // Wait for gender popover to appear
            await sleep(50);

            const isWomen = config.gender === "Kadın" || config.gender === "W";
            try {
                // Robust approach: Look for specific images anywhere in the document
                let genderBtn = null;
                // Retry getting buttons by position
                for (let k = 0; k < 15; k++) {
                    const btns = document.querySelectorAll(".popover-body .popoverBtn");
                    if (btns.length >= 2) {
                        // Index 0: Women, Index 1: Men
                        if (isWomen) {
                            genderBtn = btns[0];
                        } else {
                            genderBtn = btns[1];
                        }
                        break;
                    }
                    await sleep(200);
                }

                if (genderBtn) {
                    console.log("Gender button found. Clicking...");
                    genderBtn.click();
                } else {
                    console.warn(`Gender button (positional) not found after wait.`);
                }

            } catch (err) {
                console.error("Error selecting gender:", err);
            }
        }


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
        overlay.innerText = "BİLET SEÇİLDİ! Lütfen Ödeme Yapın.";
        document.body.appendChild(overlay);
        chrome.runtime.sendMessage({ action: "LOG", message: "Koltuk (" + koltukNo + ") başarıyla seçildi. Ödeme bekleniyor." }).catch(() => { });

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
