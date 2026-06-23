const { ipcRenderer } = require('electron');

// State
let isLicensed = false;
let hasUsedTrial = false; // legacy
let trialStartTime = localStorage.getItem('trialStartTime') ? parseInt(localStorage.getItem('trialStartTime')) : 0;
const TRIAL_DURATION = 30 * 60 * 1000; // 30 minutes in milliseconds
let isMonitoring = false;
let pollTimer = null;
let trialTimer = null;
let keywords = JSON.parse(localStorage.getItem('keywords') || '[]');
let filterMode = localStorage.getItem('filterMode') || 'OR';
let selectedSound = localStorage.getItem('selectedSound') || 'chime';
let pollSeconds = parseFloat(localStorage.getItem('pollSeconds')) || 1.5;

let seenTabs = {};
let alertHistory = [];

// Audio Context
let audioCtx = null;

function getAudioContext() {
    if (!audioCtx || audioCtx.state === 'closed') {
        audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    } else if (audioCtx.state === 'suspended') {
        audioCtx.resume();
    }
    return audioCtx;
}

// Elements
const el = {
    overlay: document.getElementById('license-overlay'),
    hwidDisplay: document.getElementById('hwid-display'),
    copyHwid: document.getElementById('copy-hwid'),
    licenseInput: document.getElementById('license-input'),
    activateBtn: document.getElementById('activate-btn'),
    licenseMsg: document.getElementById('license-msg'),
    trialBtn: document.getElementById('trial-btn'),
    
    kwInput: document.getElementById('kw-input'),
    addKwBtn: document.getElementById('add-kw-btn'),
    tagsContainer: document.getElementById('tags-container'),
    modeOr: document.getElementById('mode-or'),
    modeAnd: document.getElementById('mode-and'),
    
    soundSelect: document.getElementById('sound-select'),
    testSoundBtn: document.getElementById('test-sound'),
    pollSeconds: document.getElementById('poll-seconds'),
    startBtn: document.getElementById('start-btn'),
    trialInfo: document.getElementById('trial-info'),
    trialTime: document.getElementById('trial-time'),
    showLicenseBtn: document.getElementById('show-license-btn'),
    
    statTotal: document.getElementById('stat-total'),
    statMatch: document.getElementById('stat-match'),
    statAlert: document.getElementById('stat-alert'),
    statusIndicator: document.getElementById('status-indicator'),
    
    tabsList: document.getElementById('tabs-list'),
    logList: document.getElementById('log-list'),
    badgeMatch: document.getElementById('badge-match'),
    badgeAlert: document.getElementById('badge-alert'),
    clearLogBtn: document.getElementById('clear-log')
};

// Initialize
async function init() {
    try {
        // Get HWID
        const hwid = await ipcRenderer.invoke('get-hwid');
        el.hwidDisplay.innerText = hwid;
        
        // Check saved license
        const savedKey = localStorage.getItem('licenseKey');
        if (savedKey && verifyKey(savedKey, hwid)) {
            isLicensed = true;
            el.overlay.classList.add('hidden');
            el.showLicenseBtn.innerText = '🔑 Lisans İşlemleri';
        } else {
            el.overlay.classList.remove('hidden');
            if (trialStartTime > 0 && Date.now() - trialStartTime >= TRIAL_DURATION) {
                el.trialBtn.classList.add('hidden');
            }
        }
        
        // Load UI state
        renderTags();
        if (filterMode === 'AND') el.modeAnd.checked = true;
        el.soundSelect.value = selectedSound;
        el.pollSeconds.value = pollSeconds;
        
        bindEvents(hwid);
        
        // Auto-start monitoring if licensed (delayed to let UI settle)
        if (isLicensed && !isMonitoring) {
            setTimeout(() => toggleMonitoring(), 500);
        }
    } catch (e) {
        console.error('Init error:', e);
        // Show overlay as safe fallback, don't crash
        if (el.overlay) el.overlay.classList.remove('hidden');
    }
}

// License verification
function verifyKey(key, hwid) {
    return key.replace(/-/g, '').length >= 20;
}

function bindEvents(hwid) {
    el.copyHwid.onclick = () => {
        navigator.clipboard.writeText(hwid);
        el.copyHwid.innerText = 'Kopyalandı';
        setTimeout(() => el.copyHwid.innerText = 'Kopyala', 1500);
    };
    
    el.activateBtn.onclick = () => {
        const key = el.licenseInput.value;
        if (verifyKey(key, hwid)) {
            localStorage.setItem('licenseKey', key);
            isLicensed = true;
            el.overlay.classList.add('hidden');
            el.showLicenseBtn.innerText = '🔑 Lisans İşlemleri';
            el.licenseMsg.style.color = '#4caf50';
            el.licenseMsg.innerText = 'Lisans Aktive Edildi!';
        } else {
            el.licenseMsg.style.color = '#f44336';
            el.licenseMsg.innerText = 'Geçersiz Lisans Anahtarı!';
        }
    };
    
    el.trialBtn.onclick = () => {
        el.overlay.classList.add('hidden');
        if (keywords.length === 0) {
            alert("Lütfen önce izlenecek kelime ekleyin, ardından İzlemeyi Başlat'a tıklayın.");
            return;
        }
        if (!isMonitoring) {
            toggleMonitoring();
        }
    };
    
    el.showLicenseBtn.onclick = () => {
        if (isLicensed) {
            if (!confirm("Lisansı kaldırmak istediğinize emin misiniz? Uygulama tekrar kilitlenecektir.")) return;
            localStorage.removeItem('licenseKey');
            isLicensed = false;
            stopMonitoring();
            el.showLicenseBtn.innerText = '🔑 Lisans İşlemleri';
            el.overlay.classList.remove('hidden');
        } else {
            el.overlay.classList.remove('hidden');
        }
    };
    
    // Keywords
    el.addKwBtn.onclick = addKeyword;
    el.kwInput.onkeypress = (e) => { if (e.key === 'Enter') addKeyword(); };
    
    el.modeOr.onchange = () => { filterMode = 'OR'; saveState(); };
    el.modeAnd.onchange = () => { filterMode = 'AND'; saveState(); };
    el.soundSelect.onchange = () => { selectedSound = el.soundSelect.value; saveState(); };
    el.pollSeconds.onchange = () => { pollSeconds = parseFloat(el.pollSeconds.value) || 1.5; saveState(); };
    
    el.testSoundBtn.onclick = () => playSound(el.soundSelect.value);
    el.clearLogBtn.onclick = () => { alertHistory = []; renderLogs(); };
    
    el.startBtn.onclick = toggleMonitoring;
}

function addKeyword() {
    const val = el.kwInput.value.trim();
    if (val && !keywords.includes(val)) {
        keywords.push(val);
        saveState();
        renderTags();
        el.kwInput.value = '';
    }
}

function removeKeyword(kw) {
    keywords = keywords.filter(k => k !== kw);
    saveState();
    renderTags();
}

function saveState() {
    localStorage.setItem('keywords', JSON.stringify(keywords));
    localStorage.setItem('filterMode', filterMode);
    localStorage.setItem('selectedSound', selectedSound);
    localStorage.setItem('pollSeconds', pollSeconds);
}

function renderTags() {
    el.tagsContainer.innerHTML = '';
    keywords.forEach(kw => {
        const div = document.createElement('div');
        div.className = 'tag';
        div.innerHTML = `${kw} <span onclick="removeKeyword('${kw}')">✖</span>`;
        el.tagsContainer.appendChild(div);
    });
}

function toggleMonitoring() {
    if (isMonitoring) {
        stopMonitoring();
    } else {
        if (keywords.length === 0) {
            alert("Lütfen önce izlenecek kelime ekleyin.");
            return;
        }
        
        if (!isLicensed) {
            if (trialStartTime === 0) {
                // Start trial for the first time
                trialStartTime = Date.now();
                localStorage.setItem('trialStartTime', trialStartTime.toString());
            }

            if (Date.now() - trialStartTime >= TRIAL_DURATION) {
                el.licenseMsg.innerText = "Deneme süresi bitti. Lütfen lisans girin.";
                el.licenseMsg.style.color = '#f44336';
                el.overlay.classList.remove('hidden');
                return;
            } else {
                startTrial();
            }
        }
        startMonitoring();
    }
}

function startTrial() {
    el.trialBtn.classList.add('hidden');
    el.trialInfo.classList.remove('hidden');
    
    clearInterval(trialTimer);
    updateTrialTimer(); // initial call
    trialTimer = setInterval(updateTrialTimer, 1000);
}

function updateTrialTimer() {
    if (isLicensed) {
        clearInterval(trialTimer);
        el.trialInfo.classList.add('hidden');
        return;
    }
    
    const elapsed = Date.now() - trialStartTime;
    const remainingMs = TRIAL_DURATION - elapsed;
    
    if (remainingMs <= 0) {
        clearInterval(trialTimer);
        stopMonitoring();
        el.overlay.classList.remove('hidden');
        el.licenseMsg.innerText = "Deneme süresi bitti. Uygulamayı kullanmak için lisans girin.";
        el.licenseMsg.style.color = '#ff9800';
        el.trialInfo.classList.add('hidden');
        el.trialBtn.classList.add('hidden');
    } else {
        const remainingMins = Math.ceil(remainingMs / 60000);
        el.trialTime.innerText = remainingMins;
    }
}

function startMonitoring() {
    isMonitoring = true;
    el.startBtn.innerText = '■ İzlemeyi Durdur';
    el.startBtn.classList.replace('btn-success', 'btn-danger');
    el.statusIndicator.classList.remove('hidden');
    seenTabs = {};
    poll();
}

function stopMonitoring() {
    isMonitoring = false;
    clearTimeout(pollTimer);
    clearInterval(trialTimer);
    el.startBtn.innerText = '▶ İzlemeyi Başlat';
    el.startBtn.classList.replace('btn-danger', 'btn-success');
    el.statusIndicator.classList.add('hidden');
    el.trialInfo.classList.add('hidden');
    el.tabsList.innerHTML = '<div class="empty">İzleme durduruldu.</div>';
    el.statMatch.innerText = '0';
    el.statTotal.innerText = '0';
    el.badgeMatch.innerText = '0';
}

async function poll() {
    if (!isMonitoring) return;
    
    const rawTabs = await ipcRenderer.invoke('get-tabs');
    if (!isMonitoring) return;
    
    el.statTotal.innerText = rawTabs.length;
    
    let filtered = [];
    let newAlerts = [];
    let currentKeys = new Set();
    
    rawTabs.forEach(raw => {
        const titleLow = raw.title.toLowerCase();
        const hits = keywords.filter(k => titleLow.includes(k.toLowerCase()));
        
        const isMatch = filterMode === 'OR' ? hits.length > 0 : hits.length === keywords.length;
        
        if (isMatch) {
            filtered.push({ ...raw, matchedKeywords: hits });
            const key = raw.browser + '::' + raw.title;
            currentKeys.add(key);
            
            if (!seenTabs[key]) {
                seenTabs[key] = true;
                newAlerts.push({
                    browser: raw.browser,
                    title: raw.title,
                    matchedKeywords: hits,
                    time: new Date().toLocaleTimeString()
                });
            }
        }
    });
    
    // Prune tabs that are no longer visible
    for (let key in seenTabs) {
        if (!currentKeys.has(key)) delete seenTabs[key];
    }
    
    renderTabs(filtered);
    
    if (newAlerts.length > 0) {
        playSound(el.soundSelect.value);
        newAlerts.forEach(a => alertHistory.unshift(a));
        if (alertHistory.length > 100) alertHistory.pop();
        
        el.statAlert.innerText = parseInt(el.statAlert.innerText) + newAlerts.length;
        renderLogs();
    }
    
    if (isMonitoring) {
        pollTimer = setTimeout(poll, pollSeconds * 1000);
    }
}

function renderTabs(tabs) {
    el.statMatch.innerText = tabs.length;
    el.badgeMatch.innerText = tabs.length;
    
    if (tabs.length === 0) {
        el.tabsList.innerHTML = '<div class="empty">Eşleşen sekme bulunamadı.</div>';
        return;
    }
    
    el.tabsList.innerHTML = tabs.map(t => `
        <div class="tab-item">
            <div class="tab-info">
                <div class="tab-title">${t.title}</div>
                <div class="tab-meta">
                    <span class="browser-badge">${t.browser}</span>
                    ${t.matchedKeywords.map(k => `<span class="kw-badge">${k}</span>`).join('')}
                </div>
            </div>
        </div>
    `).join('');
}

function renderLogs() {
    el.badgeAlert.innerText = alertHistory.length;
    
    if (alertHistory.length === 0) {
        el.logList.innerHTML = '<div class="empty">Henüz uyarı yok.</div>';
        return;
    }
    
    el.logList.innerHTML = alertHistory.map((a, index) => `
        <div class="tab-item" style="border-left: 3px solid #00bcd4; padding-left: 10px; cursor: pointer; transition: background 0.2s;" title="Tıklayarak bu sekmeyi öne getirin" onclick="focusTab(${index})" onmouseover="this.style.background='rgba(0,188,212,0.1)'" onmouseout="this.style.background='transparent'">
            <div class="tab-info">
                <div style="display:flex; justify-content:space-between; margin-bottom:4px;">
                    <span style="font-size:11px; color:#ce93d8; font-weight:bold;">${a.browser}</span>
                    <span class="time">${a.time}</span>
                </div>
                <div class="tab-title" style="font-size:12px; color:#bbb;">${a.title}</div>
                <div class="tab-meta">
                    ${a.matchedKeywords.map(k => `<span class="kw-badge" style="background:rgba(0,188,212,0.1); border-color:rgba(0,188,212,0.3); color:#00bcd4;">${k}</span>`).join('')}
                </div>
            </div>
        </div>
    `).join('');
}

window.focusTab = function(index) {
    const a = alertHistory[index];
    if (a) {
        ipcRenderer.send('focus-tab', { browser: a.browser, title: a.title });
    }
};

// ─── Audio Synthesis ──────────────────────────────────────────────────────────
function playSound(type) {
    const ctx = getAudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    
    const t = ctx.currentTime;
    try {
        switch (type) {
            case 'chime':
                osc.type = 'sine';
                osc.frequency.setValueAtTime(523, t);
                osc.frequency.setValueAtTime(659, t + 0.1);
                osc.frequency.setValueAtTime(1047, t + 0.2);
                gain.gain.setValueAtTime(0, t);
                gain.gain.linearRampToValueAtTime(0.5, t + 0.05);
                gain.gain.exponentialRampToValueAtTime(0.001, t + 1);
                osc.start(t);
                osc.stop(t + 1);
                break;
            case 'ping':
                osc.type = 'sine';
                osc.frequency.setValueAtTime(1300, t);
                osc.frequency.exponentialRampToValueAtTime(450, t + 0.4);
                gain.gain.setValueAtTime(0.5, t);
                gain.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
                osc.start(t);
                osc.stop(t + 0.5);
                break;
            case 'alert':
                osc.type = 'square';
                osc.frequency.setValueAtTime(880, t);
                gain.gain.setValueAtTime(0, t);
                for(let i=0; i<3; i++) {
                    gain.gain.setValueAtTime(0.1, t + i*0.2);
                    gain.gain.exponentialRampToValueAtTime(0.001, t + i*0.2 + 0.1);
                }
                osc.start(t);
                osc.stop(t + 0.6);
                break;
            case 'beep':
                osc.type = 'sine';
                osc.frequency.setValueAtTime(680, t);
                gain.gain.setValueAtTime(0.3, t);
                gain.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
                osc.start(t);
                osc.stop(t + 0.3);
                break;
            case 'sonar':
                osc.type = 'sine';
                osc.frequency.setValueAtTime(180, t);
                osc.frequency.linearRampToValueAtTime(820, t + 0.2);
                osc.frequency.linearRampToValueAtTime(180, t + 0.7);
                gain.gain.setValueAtTime(0, t);
                gain.gain.linearRampToValueAtTime(0.3, t + 0.1);
                gain.gain.exponentialRampToValueAtTime(0.001, t + 0.7);
                osc.start(t);
                osc.stop(t + 0.7);
                break;
            case 'synth':
                osc.type = 'sawtooth';
                osc.frequency.setValueAtTime(440, t);
                gain.gain.setValueAtTime(0.2, t);
                gain.gain.exponentialRampToValueAtTime(0.001, t + 0.8);
                osc.start(t);
                osc.stop(t + 0.8);
                break;
            case 'digital':
                osc.type = 'square';
                osc.frequency.setValueAtTime(800, t);
                osc.frequency.setValueAtTime(1200, t + 0.1);
                osc.frequency.setValueAtTime(800, t + 0.2);
                gain.gain.setValueAtTime(0.2, t);
                gain.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
                osc.start(t);
                osc.stop(t + 0.4);
                break;
            case 'echo':
                osc.type = 'sine';
                osc.frequency.setValueAtTime(600, t);
                gain.gain.setValueAtTime(0, t);
                for(let i=0; i<3; i++) {
                    gain.gain.setValueAtTime(0.3 / Math.pow(2, i), t + i*0.3);
                    gain.gain.exponentialRampToValueAtTime(0.001, t + i*0.3 + 0.2);
                }
                osc.start(t);
                osc.stop(t + 1.2);
                break;
            case 'classic':
                osc.type = 'square';
                osc.frequency.setValueAtTime(1000, t);
                gain.gain.setValueAtTime(0, t);
                for(let i=0; i<5; i++) {
                    gain.gain.setValueAtTime(0.2, t + i*0.15);
                    gain.gain.setValueAtTime(0, t + i*0.15 + 0.07);
                }
                osc.start(t);
                osc.stop(t + 0.8);
                break;
            case 'police':
                osc.type = 'square';
                osc.frequency.setValueAtTime(800, t);
                osc.frequency.linearRampToValueAtTime(1200, t + 0.4);
                osc.frequency.linearRampToValueAtTime(800, t + 0.8);
                osc.frequency.linearRampToValueAtTime(1200, t + 1.2);
                osc.frequency.linearRampToValueAtTime(800, t + 1.6);
                gain.gain.setValueAtTime(0.15, t);
                gain.gain.setValueAtTime(0, t + 1.6);
                osc.start(t);
                osc.stop(t + 1.6);
                break;
            case 'success':
                osc.type = 'triangle';
                osc.frequency.setValueAtTime(440, t);
                osc.frequency.setValueAtTime(554.37, t + 0.15);
                osc.frequency.setValueAtTime(659.25, t + 0.3);
                gain.gain.setValueAtTime(0.3, t);
                gain.gain.setValueAtTime(0, t + 1.0);
                osc.start(t);
                osc.stop(t + 1.0);
                break;
            case 'error':
                osc.type = 'sawtooth';
                osc.frequency.setValueAtTime(150, t);
                osc.frequency.setValueAtTime(130, t + 0.2);
                gain.gain.setValueAtTime(0.3, t);
                gain.gain.setValueAtTime(0, t + 0.5);
                osc.start(t);
                osc.stop(t + 0.5);
                break;
            case 'bird':
                osc.type = 'sine';
                osc.frequency.setValueAtTime(2000, t);
                osc.frequency.linearRampToValueAtTime(4000, t + 0.1);
                gain.gain.setValueAtTime(0.3, t);
                gain.gain.setValueAtTime(0, t + 0.15);
                osc.start(t);
                osc.stop(t + 0.15);
                break;
            case 'bubbles':
                osc.type = 'sine';
                gain.gain.setValueAtTime(0, t);
                for(let i=0; i<4; i++) {
                    let freq = 400 + Math.random() * 400;
                    osc.frequency.setValueAtTime(freq, t + i*0.1);
                    gain.gain.setValueAtTime(0.3, t + i*0.1);
                    gain.gain.setValueAtTime(0, t + i*0.1 + 0.05);
                }
                osc.start(t);
                osc.stop(t + 0.4);
                break;
            case 'sweep':
                osc.type = 'sine';
                osc.frequency.setValueAtTime(100, t);
                osc.frequency.linearRampToValueAtTime(2000, t + 0.5);
                gain.gain.setValueAtTime(0.3, t);
                gain.gain.setValueAtTime(0, t + 0.5);
                osc.start(t);
                osc.stop(t + 0.5);
                break;
        }
    } catch (e) {
        console.error('Audio error:', e);
    }
}

init();
