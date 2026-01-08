// Listen for messages from background script
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.action === 'GET_FINGERPRINT') {
        getFingerprint().then(fp => sendResponse({ fingerprint: fp }));
        return true; // Keep channel open for async response
    }
});

async function getFingerprint() {
    try {
        const components = [];

        // HYBRID STABLE FINGERPRINTING (Gen 5 - High Entropy)
        // Goal: Maximize uniqueness while keeping cross-browser stability for Chromium.

        // 1. Hardware Info (Class Level)
        components.push(`cpu:${navigator.hardwareConcurrency || 'uk'}`);
        components.push(`ram:${navigator.deviceMemory || 'uk'}`);
        components.push(`plat:${navigator.platform || 'uk'}`);
        components.push(`tz:${new Date().getTimezoneOffset()}`);

        // 2. WebGL GPU Info (Device Level - High Entropy)
        const gpuInfo = getWebGLFingerprint();
        if (gpuInfo) components.push(`gpu:${gpuInfo}`);

        // 3. WebGL Capabilities (Hardware Limits)
        // detailed hardware specific constants (e.g. Max Texture Size)
        const glParams = getWebGLParams();
        if (glParams) components.push(`glp:${glParams}`);

        // 4. Canvas Geometry (Geometric only - No Text)
        // Drawing specific shapes to catch rendering differences between GPUs
        // We avoid TEXT because font rendering varies too much between browsers.
        const canvasFp = await getCanvasGeometry();
        if (canvasFp) components.push(`cvs:${canvasFp}`);

        const sourceString = components.join('||');
        // console.log("Gen5 Fingerprint Source:", sourceString); 
        return await sha256(sourceString);
    } catch (e) {
        console.error("Fingerprint error:", e);
        return 'fallback-gen5-' + (navigator.platform || 'unknown');
    }
}

function getWebGLParams() {
    try {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        if (!gl) return null;

        const params = [
            gl.MAX_TEXTURE_SIZE,
            gl.MAX_VIEWPORT_DIMS,
            gl.MAX_VERTEX_ATTRIBS,
            gl.ALIASED_LINE_WIDTH_RANGE,
            gl.ALIASED_POINT_SIZE_RANGE,
            gl.MAX_VARYING_VECTORS,
            gl.MAX_VERTEX_UNIFORM_VECTORS
        ];

        return params.map(p => {
            const val = gl.getParameter(p);
            if (val && val.length) return Array.from(val).join('-');
            return val;
        }).join('_');
    } catch (e) {
        return null;
    }
}

async function getCanvasGeometry() {
    return new Promise((resolve) => {
        try {
            const canvas = document.getElementById('fingerprint-canvas');
            if (!canvas) { resolve('no-canvas'); return; }
            const ctx = canvas.getContext('2d');

            // Clear
            ctx.clearRect(0, 0, canvas.width, canvas.height);

            // Draw stable geometry
            ctx.globalCompositeOperation = "multiply";

            ctx.fillStyle = "#FF00FF";
            ctx.beginPath();
            ctx.arc(50, 50, 50, 0, Math.PI * 2, true);
            ctx.closePath();
            ctx.fill();

            ctx.fillStyle = "#00FFFF";
            ctx.beginPath();
            ctx.arc(100, 50, 50, 0, Math.PI * 2, true);
            ctx.closePath();
            ctx.fill();

            ctx.fillStyle = "#FFFF00";
            ctx.beginPath();
            ctx.arc(75, 100, 50, 0, Math.PI * 2, true);
            ctx.closePath();
            ctx.fill();

            // Hash the base64 data
            resolve(canvas.toDataURL());
        } catch (e) {
            resolve("canvas-error");
        }
    });
}

function getWebGLFingerprint() {
    try {
        const canvas = document.createElement('canvas');
        const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
        if (!gl) return null;

        const debugInfo = gl.getExtension('WEBGL_debug_renderer_info');
        if (!debugInfo) return null;

        const renderer = gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL);
        const vendor = gl.getParameter(debugInfo.UNMASKED_VENDOR_WEBGL);

        return `${vendor}||${renderer}`;
    } catch (e) {
        return null;
    }
}

async function sha256(message) {
    const msgBuffer = new TextEncoder().encode(message);
    const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}
