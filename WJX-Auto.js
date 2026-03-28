// ==UserScript==
// @name         问卷星智能答题器
// @namespace    http://tampermonkey.net/
// @version      1.0
// @description  智能答题 · 按题配置填空池 · 有配置自动开始
// @author       Sakura
// @match        *://*.wjx.cn/*
// @match        *://*.wjx.top/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    // ==================== 常量 ====================

    const STORAGE_KEY = 'wjx_autofill_v4';
    const URL_STORAGE_KEY = 'wjx_form_url_v4';
    const PAGE_TYPES = { FORM: 'form', COMPLETE: 'complete', VERIFY: 'verify' };

    // ==================== 默认配置 ====================

    const DEFAULT_CONFIG = {
        global: {
            autoSubmit: false,
            autoReturn: true,
            returnDelay: 2000,
            delayBetweenQuestions: 700,
            randomDelay: true,
            submitButtonSelector: null,
            submitButtonText: null,
        },
        // 填空题：{ [questionNumber]: ["答案1","答案2",...] }
        textPools: {},
        choiceConfig: {
            byId: {},
            default: {
                radio:    { type: 'random' },
                checkbox: { type: 'random', minSelect: 1, maxSelect: 3 },
                matrix:   { type: 'middle' },
                scale:    { type: 'middle' },
            },
        },
    };

    let CONFIG = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    let isRunning = false;
    let shouldStop = false;
    let panelCreated = false;
    let originalFormUrl = null;

    // ==================== 工具函数 ====================

    const delay = ms => new Promise(r => setTimeout(r, ms));
    const randomInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
    const randomChoice = arr => arr && arr.length ? arr[Math.floor(Math.random() * arr.length)] : null;

    function weightedRandom(weights) {
        const total = weights.reduce((a, b) => a + b, 0);
        let r = Math.random() * total;
        for (let i = 0; i < weights.length; i++) { r -= weights[i]; if (r <= 0) return i; }
        return weights.length - 1;
    }

    function triggerEvents(el) {
        ['click', 'change', 'input', 'blur'].forEach(t => el.dispatchEvent(new Event(t, { bubbles: true, cancelable: true })));
        if (window.jQuery) try { window.jQuery(el).trigger('click').trigger('change'); } catch (e) {}
    }

    function isVisible(el) {
        if (!el) return false;
        const s = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' && r.width > 0 && r.height > 0;
    }

    // ==================== 存储 ====================

    function saveConfig() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(CONFIG));
            if (originalFormUrl) localStorage.setItem(URL_STORAGE_KEY, originalFormUrl);
            return true;
        }
        catch (e) { return false; }
    }

    function loadConfig() {
        try {
            const s = localStorage.getItem(STORAGE_KEY);
            if (s) { CONFIG = deepMerge(DEFAULT_CONFIG, JSON.parse(s)); }
        } catch (e) {}
        originalFormUrl = localStorage.getItem(URL_STORAGE_KEY) || window.location.href;
        return !!localStorage.getItem(STORAGE_KEY);
    }

    function deepMerge(defaults, saved) {
        const result = JSON.parse(JSON.stringify(defaults));
        for (const key in saved) {
            if (!saved.hasOwnProperty(key)) continue;
            if (typeof saved[key] === 'object' && saved[key] !== null && !Array.isArray(saved[key])) {
                result[key] = deepMerge(result[key] || {}, saved[key]);
            } else {
                result[key] = saved[key];
            }
        }
        return result;
    }

    // ==================== 页面识别 ====================

    function detectPageType() {
        const url = window.location.href;
        const path = window.location.pathname;
        if (path.includes('complete') || url.includes('completemobile')) return PAGE_TYPES.COMPLETE;
        const isVerify = path.includes('verify') || url.includes('/verify');
        const hasForm = document.querySelector('.field, .ui-field-contain, #ctlNext, .submitbtn, input[type="radio"], input[type="checkbox"]');
        if (isVerify && !hasForm) return PAGE_TYPES.VERIFY;
        return PAGE_TYPES.FORM;
    }

    // ==================== 题型识别 ====================

    function analyzeQuestions() {
        const selectors = ['.field.ui-field-contain', '.field', 'div[id^="div"]', '.ui-field-contain'];
        let questions = [];
        for (const sel of selectors) {
            const els = document.querySelectorAll(sel);
            if (els.length > 0) { questions = Array.from(els); break; }
        }

        return questions.map((q, index) => {
            const titleEl = q.querySelector('.topic-title, .field-label, .topichtml, [class*="title"]');
            const text = titleEl ? titleEl.textContent.trim() : '';
            const numMatch = text.match(/^\d+/);
            const number = numMatch ? parseInt(numMatch[0]) : (index + 1);

            const radios     = q.querySelectorAll('input[type="radio"]');
            const checkboxes = q.querySelectorAll('input[type="checkbox"]');
            const textInputs = q.querySelectorAll('input[type="text"], textarea');
            const scaleLinks = q.querySelectorAll('.scale-rating a[val]');
            const tbody      = q.querySelector('tbody');

            let type = 'unknown', inputs = [], options = [];

            if (scaleLinks.length > 0 && !tbody) {
                type = 'scale'; inputs = Array.from(scaleLinks);
                options = inputs.map((el, i) => ({ index: i, text: el.textContent.trim() }));
            } else if (tbody) {
                type = 'matrix';
                const rows = Array.from(tbody.querySelectorAll('tr')).filter(tr =>
                    !tr.classList.contains('trlabel') && tr.querySelectorAll('a[val]').length > 0
                );
                inputs = rows;
                options = rows.map((row, i) => ({
                    index: i,
                    label: row.querySelector('td:first-child')?.textContent.trim() || `行${i + 1}`
                }));
            } else if (checkboxes.length > 0) {
                type = 'checkbox'; inputs = Array.from(checkboxes);
                options = inputs.map((el, i) => ({
                    index: i,
                    text: el.closest('label')?.textContent.trim() || el.parentElement.querySelector('label')?.textContent.trim() || `选项${i + 1}`
                }));
            } else if (radios.length > 0) {
                type = 'radio'; inputs = Array.from(radios);
                options = inputs.map((el, i) => ({
                    index: i,
                    text: el.closest('label')?.textContent.trim() || el.parentElement.querySelector('label')?.textContent.trim() || `选项${i + 1}`
                }));
            } else if (textInputs.length > 0) {
                type = 'text'; inputs = Array.from(textInputs);
            }

            return { index, number, text, type, element: q, inputs, options };
        });
    }

    // ==================== 填写函数 ====================

    async function fillRadio(q, cfg) {
        const items = q.inputs; if (!items.length) return false;
        let idx;
        if (cfg.type === 'fixed')    idx = cfg.value;
        else if (cfg.type === 'weighted') idx = weightedRandom(cfg.weights);
        else if (cfg.type === 'middle')   idx = Math.floor(items.length / 2);
        else if (cfg.type === 'first')    idx = 0;
        else if (cfg.type === 'last')     idx = items.length - 1;
        else                              idx = randomInt(0, items.length - 1);
        idx = Math.min(idx, items.length - 1);
        const r = items[idx];
        r.checked = true;
        const label = r.closest('label') || r.parentElement.querySelector('label');
        if (label) label.click();
        r.click(); triggerEvents(r);
        return true;
    }

    async function fillCheckbox(q, cfg) {
        const items = q.inputs; if (!items.length) return false;
        let targets = [];
        if (cfg.type === 'fixed') {
            targets = Array.isArray(cfg.value) ? cfg.value : [cfg.value];
        } else {
            const min = cfg.minSelect || 1;
            const max = cfg.maxSelect || Math.min(3, items.length);
            const count = randomInt(min, max);
            const pool = Array.from({ length: items.length }, (_, i) => i);
            for (let i = 0; i < count && pool.length; i++) {
                const ri = randomInt(0, pool.length - 1);
                targets.push(pool[ri]); pool.splice(ri, 1);
            }
        }
        for (const idx of targets) {
            if (idx >= items.length) continue;
            const cb = items[idx];
            ['mousedown', 'mouseup', 'click'].forEach(t =>
                cb.dispatchEvent(new MouseEvent(t, { view: window, bubbles: true, cancelable: true }))
            );
            await delay(150);
            if (!cb.checked) { const p = cb.closest('div, label, li'); if (p) { p.click(); await delay(100); } }
        }
        await delay(400);
        return true;
    }

    async function fillMatrix(q, cfg) {
        if (!q.element.querySelector('tbody')) return false;
        q.inputs.forEach((row, ri) => {
            const links = row.querySelectorAll('a[val]'); if (!links.length) return;
            let idx;
            if (cfg.type === 'fixed' && Array.isArray(cfg.value)) idx = cfg.value[ri] ?? cfg.value[0] ?? 0;
            else if (cfg.type === 'weighted') idx = weightedRandom(cfg.weights);
            else if (cfg.type === 'middle')   idx = Math.floor(links.length / 2);
            else                              idx = randomInt(0, links.length - 1);
            idx = Math.min(idx, links.length - 1);
            links[idx].click(); triggerEvents(links[idx]);
        });
        return true;
    }

    async function fillScale(q, cfg) {
        const links = q.inputs; if (!links.length) return false;
        let idx;
        if (cfg.type === 'fixed')  idx = cfg.value;
        else if (cfg.type === 'middle') idx = Math.floor(links.length / 2);
        else                            idx = randomInt(0, links.length - 1);
        idx = Math.min(idx, links.length - 1);
        links[idx].click(); triggerEvents(links[idx]);
        return true;
    }

    async function fillText(q) {
        const inputs = q.element.querySelectorAll('input[type="text"], textarea');
        if (!inputs.length) return false;
        // 从按题号配置的池中取
        const pool = CONFIG.textPools[q.number];
        if (!pool || pool.length === 0) {
            console.warn(`⚠️ 题号 ${q.number} 无填空池配置，跳过`);
            return false;
        }
        inputs.forEach(input => {
            const answer = randomChoice(pool);
            input.value = answer;
            input.focus();
            triggerEvents(input);
            input.blur();
        });
        console.log(`✅ 填空题 ${q.number}: 填入 "${randomChoice(pool)}"`);
        return true;
    }

    // ==================== 提交按钮 ====================

    function findSubmitButton() {
        if (CONFIG.global.submitButtonSelector) {
            const btn = document.querySelector(CONFIG.global.submitButtonSelector);
            if (btn && isVisible(btn)) return btn;
        }
        const precise = ['#ctlNext', '.submitbtn', '.submitbutton', '#submit_button', 'input[type="submit"]', 'button[type="submit"]', 'input[name="submit"]'];
        for (const sel of precise) { const b = document.querySelector(sel); if (b && isVisible(b)) return b; }
        const keywords = ['提交', '交卷', '完成', '提交问卷', '确认提交'];
        for (const el of document.querySelectorAll('div[onclick], button, input[type="button"], a[onclick]')) {
            const text = (el.textContent || el.value || '').trim();
            if (keywords.includes(text) && isVisible(el)) return el;
        }
        for (const el of document.querySelectorAll('div[onclick], button, input[type="button"]')) {
            const text = (el.textContent || el.value || '').trim();
            if (keywords.some(k => text.includes(k)) && isVisible(el) && el.offsetWidth > 40 && el.offsetHeight > 20) return el;
        }
        for (const el of document.querySelectorAll('div, button')) {
            const cn = (el.className || '').toLowerCase(), id = (el.id || '').toLowerCase();
            if ((cn.includes('submit') || id.includes('submit') || cn.includes('next') || id.includes('next')) && isVisible(el) && el.offsetWidth > 40 && el.offsetHeight > 20) return el;
        }
        return null;
    }

    function rememberSubmitButton(btn) {
        if (!btn) return;
        let sel = '';
        if (btn.id) sel = `#${btn.id}`;
        else if (btn.className) { const cls = btn.className.split(' ').filter(c => c.trim()); if (cls.length) sel = `.${cls.join('.')}`; }
        CONFIG.global.submitButtonSelector = sel;
        CONFIG.global.submitButtonText = (btn.textContent || btn.value || '').trim();
        saveConfig();
    }

    async function handleCaptcha() {
        for (const sel of ['#rectMask', '#captcha', '.captcha', '#smartVerify', '.verify-mask', '[id*="captcha"]', '[class*="captcha"]']) {
            const el = document.querySelector(sel);
            if (el && el.offsetParent !== null) { el.click(); await delay(1000); }
        }
        const box = document.getElementById('confirm_box');
        if (box && box.offsetParent !== null) {
            const btn = box.querySelector('button:first-child, .mainBgColor');
            if (btn) { btn.click(); await delay(500); }
        }
    }

    async function clickSubmitButton() {
        const btn = findSubmitButton();
        if (!btn) { showStatus('未找到提交按钮，请手动点击后脚本会记住', 'error'); return false; }
        btn.scrollIntoView({ behavior: 'smooth', block: 'center' });
        await delay(300);
        ['mousedown', 'mouseup', 'click'].forEach(t => btn.dispatchEvent(new MouseEvent(t, { view: window, bubbles: true, cancelable: true, buttons: 1 })));
        btn.click();
        if (!CONFIG.global.submitButtonSelector) rememberSubmitButton(btn);
        return true;
    }

    // ==================== 主控逻辑 ====================

    async function autoFill() {
        if (isRunning) return;
        isRunning = true; shouldStop = false;
        updateStartButton(true);
        showStatus('开始自动答题...', 'info');

        const questions = analyzeQuestions();
        let ok = 0, fail = 0;

        for (const q of questions) {
            if (shouldStop) break;
            const cfg = CONFIG.choiceConfig.byId[q.number] || CONFIG.choiceConfig.default[q.type] || { type: 'random' };
            try {
                let res = false;
                if (q.type === 'radio')    res = await fillRadio(q, cfg);
                else if (q.type === 'checkbox') res = await fillCheckbox(q, cfg);
                else if (q.type === 'matrix')   res = await fillMatrix(q, cfg);
                else if (q.type === 'scale')    res = await fillScale(q, cfg);
                else if (q.type === 'text')     res = await fillText(q);
                res ? ok++ : fail++;
            } catch (e) {
                console.error(`❌ 题号 ${q.number} 出错:`, e);
                fail++;
            }
            const d = CONFIG.global.delayBetweenQuestions;
            await delay(CONFIG.global.randomDelay ? d + randomInt(0, 400) : d);
        }

        showStatus(`答题完成 ✓ ${ok} 题成功${fail ? `，${fail} 题跳过` : ''}`, 'success');

        if (CONFIG.global.autoSubmit && !shouldStop) {
            await delay(800);
            const success = await clickSubmitButton();
            if (!success) setupSubmitListener();
            else { await delay(2000); await handleCaptcha(); }
        }

        isRunning = false;
        updateStartButton(false);
    }

    function setupSubmitListener() {
        const handler = function (e) {
            const t = e.target;
            const text = (t.textContent || t.value || '').trim();
            const isSubmit = ['提交', '交卷', '完成'].some(k => text.includes(k)) ||
                t.id === 'ctlNext' || (t.className || '').includes('submit');
            if (isSubmit) { rememberSubmitButton(t); document.removeEventListener('click', handler, true); }
        };
        document.addEventListener('click', handler, true);
        setTimeout(() => document.removeEventListener('click', handler, true), 30000);
    }

    // ==================== 检查是否有配置可自动开始 ====================

    function hasValidConfig() {
        const questions = analyzeQuestions();
        if (!questions.length) return false;
        const textQuestions = questions.filter(q => q.type === 'text');
        // 如果有填空题，所有填空题都需要配好池
        if (textQuestions.length > 0) {
            const allConfigured = textQuestions.every(q => {
                const pool = CONFIG.textPools[q.number];
                return pool && pool.length > 0;
            });
            if (!allConfigured) return false;
        }
        return true;
    }

    // ==================== UI 面板 ====================

    function createConfigPanel(isVerify = false) {
        if (panelCreated) return;
        if (!document.body) { setTimeout(() => createConfigPanel(isVerify), 500); return; }

        const style = document.createElement('style');
        style.textContent = `
            @import url('https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@400;500;600;700&display=swap');
            #wjx-panel * { box-sizing: border-box; font-family: 'Noto Sans SC', system-ui, sans-serif; }
            #wjx-panel ::-webkit-scrollbar { width: 4px; }
            #wjx-panel ::-webkit-scrollbar-track { background: #f0f0f0; }
            #wjx-panel ::-webkit-scrollbar-thumb { background: #c0c0c0; border-radius: 2px; }
            #wjx-panel input[type="number"], #wjx-panel input[type="text"], #wjx-panel select, #wjx-panel textarea {
                outline: none; transition: border-color .2s, box-shadow .2s;
            }
            #wjx-panel input[type="number"]:focus, #wjx-panel input[type="text"]:focus,
            #wjx-panel select:focus, #wjx-panel textarea:focus {
                border-color: #5b6cf8 !important;
                box-shadow: 0 0 0 3px rgba(91,108,248,.15) !important;
            }
            .wjx-btn { cursor: pointer; border: none; transition: all .18s; font-weight: 600; }
            .wjx-btn:hover { filter: brightness(1.08); transform: translateY(-1px); }
            .wjx-btn:active { transform: translateY(0); filter: brightness(.96); }
            .wjx-tag { display: inline-block; padding: 2px 8px; border-radius: 20px; font-size: 10px; font-weight: 600; letter-spacing: .5px; }
            @keyframes wjx-pulse { 0%,100%{opacity:1} 50%{opacity:.6} }
            .wjx-running { animation: wjx-pulse 1.5s infinite; }
            @keyframes wjx-slideIn { from{opacity:0;transform:translateX(20px)} to{opacity:1;transform:translateX(0)} }
            #wjx-panel { animation: wjx-slideIn .35s ease; }
            .wjx-pool-item { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
            .wjx-pool-item input { flex: 1; padding: 7px 10px; border: 1.5px solid #e8e8e8; border-radius: 8px; font-size: 12px; background: #fff; }
            .wjx-del-btn { width: 24px; height: 24px; border-radius: 6px; background: #fee2e2; color: #ef4444; border: none; cursor: pointer; font-size: 14px; display: flex; align-items: center; justify-content: center; flex-shrink: 0; transition: background .15s; }
            .wjx-del-btn:hover { background: #fecaca; }
            .wjx-add-btn { display: inline-flex; align-items: center; gap: 4px; padding: 5px 12px; border-radius: 8px; background: #f0f4ff; color: #5b6cf8; border: 1.5px dashed #a5b4fc; cursor: pointer; font-size: 12px; font-weight: 600; transition: all .15s; }
            .wjx-add-btn:hover { background: #e0e7ff; }
            .wjx-section { margin-bottom: 18px; }
            .wjx-section-title { font-size: 11px; font-weight: 700; color: #9ca3af; text-transform: uppercase; letter-spacing: 1px; margin-bottom: 10px; display: flex; align-items: center; gap: 6px; }
            .wjx-section-title::after { content:''; flex:1; height:1px; background:#f0f0f0; }
            .wjx-row { display: flex; align-items: center; justify-content: space-between; padding: 9px 12px; background: #fafafa; border-radius: 10px; margin-bottom: 6px; border: 1.5px solid #f0f0f0; }
            .wjx-label { font-size: 13px; color: #374151; font-weight: 500; }
            .wjx-toggle { position:relative; width:40px; height:22px; }
            .wjx-toggle input { opacity:0; width:0; height:0; }
            .wjx-slider { position:absolute; inset:0; border-radius:11px; background:#e2e8f0; cursor:pointer; transition:.25s; }
            .wjx-slider:before { content:''; position:absolute; width:16px; height:16px; left:3px; top:3px; background:#fff; border-radius:50%; transition:.25s; box-shadow:0 1px 4px rgba(0,0,0,.2); }
            .wjx-toggle input:checked + .wjx-slider { background: linear-gradient(135deg, #5b6cf8, #8b5cf6); }
            .wjx-toggle input:checked + .wjx-slider:before { transform: translateX(18px); }
            .wjx-question-card { background:#fff; border:1.5px solid #e8e8e8; border-radius:12px; padding:12px 14px; margin-bottom:10px; transition:border-color .2s; }
            .wjx-question-card:hover { border-color: #c7d2fe; }
            .wjx-q-header { display:flex; align-items:flex-start; gap:8px; margin-bottom:8px; }
            .wjx-q-num { min-width:24px; height:24px; border-radius:6px; background:linear-gradient(135deg,#5b6cf8,#8b5cf6); color:#fff; display:flex; align-items:center; justify-content:center; font-size:11px; font-weight:700; flex-shrink:0; }
            .wjx-q-text { font-size:12px; color:#6b7280; line-height:1.5; flex:1; }
        `;
        document.head.appendChild(style);

        const panel = document.createElement('div');
        panel.id = 'wjx-panel';
        panel.style.cssText = `
            position: fixed !important;
            top: 16px !important;
            right: 16px !important;
            width: 360px !important;
            z-index: 2147483647 !important;
            pointer-events: none !important;
        `;

        panel.innerHTML = `
            <div id="wjx-main" style="
                background: #ffffff;
                border-radius: 18px;
                box-shadow: 0 20px 60px rgba(0,0,0,.15), 0 4px 16px rgba(91,108,248,.12);
                max-height: 92vh;
                overflow-y: auto;
                overflow-x: hidden;
                pointer-events: auto;
                border: 1.5px solid rgba(91,108,248,.2);
            ">
                <!-- Header -->
                <div style="
                    background: linear-gradient(135deg, #5b6cf8 0%, #8b5cf6 100%);
                    padding: 18px 20px 16px;
                    position: sticky; top: 0; z-index: 10;
                    border-radius: 16px 16px 0 0;
                ">
                    <div style="display:flex; align-items:center; justify-content:space-between;">
                        <div>
                            <div style="color:#fff; font-size:15px; font-weight:700; letter-spacing:.3px;">🤖 问卷星智能答题</div>
                            <div style="color:rgba(255,255,255,.75); font-size:11px; margin-top:3px;">智能识别 · 按题配置 · 自动提交</div>
                        </div>
                        <button id="wjx-collapse" style="background:rgba(255,255,255,.2); border:none; border-radius:8px; width:28px; height:28px; cursor:pointer; color:#fff; font-size:14px; display:flex; align-items:center; justify-content:center;" title="折叠">▸</button>
                    </div>
                    <!-- Status bar -->
                    <div id="wjx-status" style="
                        margin-top: 12px; padding: 8px 12px;
                        background: rgba(255,255,255,.15);
                        border-radius: 8px; font-size: 12px; color: #fff;
                        display: none; backdrop-filter: blur(8px);
                    "></div>
                </div>

                <div id="wjx-body" style="padding: 18px 16px;">

                    ${isVerify ? `
                    <div style="background:#fff7ed; border:1.5px solid #fed7aa; border-radius:10px; padding:12px 14px; margin-bottom:16px;">
                        <div style="font-size:12px; color:#92400e; font-weight:600;">⚠️ 检测到验证页</div>
                        <div style="font-size:11px; color:#b45309; margin-top:4px;">若为误判请点击"强制开始"</div>
                    </div>` : ''}

                    <!-- 提交按钮状态 -->
                    <div class="wjx-section">
                        <div class="wjx-section-title">提交按钮</div>
                        <div id="wjx-submit-status" style="padding:10px 12px; background:#f9fafb; border-radius:10px; border:1.5px solid #e8e8e8; font-size:12px; color:#6b7280; display:flex; align-items:center; justify-content:space-between; gap:8px;">
                            <span id="wjx-submit-text">🔍 自动查找中...</span>
                            <button id="btn-forget-submit" style="display:none; padding:3px 8px; background:#fee2e2; color:#ef4444; border:none; border-radius:6px; cursor:pointer; font-size:11px; font-weight:600; flex-shrink:0;">清除</button>
                        </div>
                    </div>

                    <!-- 全局设置 -->
                    <div class="wjx-section">
                        <div class="wjx-section-title">全局设置</div>
                        <div class="wjx-row">
                            <span class="wjx-label">🚀 自动提交</span>
                            <label class="wjx-toggle"><input type="checkbox" id="cfg-auto-submit"><span class="wjx-slider"></span></label>
                        </div>
                        <div class="wjx-row">
                            <span class="wjx-label">⏱ 每题延迟 (ms)</span>
                            <input type="number" id="cfg-delay" min="100" max="5000" value="700" style="width:80px; padding:5px 8px; border:1.5px solid #e8e8e8; border-radius:8px; font-size:13px; text-align:center;">
                        </div>
                        <div class="wjx-row">
                            <span class="wjx-label">🔄 完成后自动返回</span>
                            <label class="wjx-toggle"><input type="checkbox" id="cfg-auto-return"><span class="wjx-slider"></span></label>
                        </div>
                        <div class="wjx-row" id="wjx-return-delay-row">
                            <span class="wjx-label">⏳ 返回延迟 (秒)</span>
                            <input type="number" id="cfg-return-delay" min="1" max="30" value="2" style="width:70px; padding:5px 8px; border:1.5px solid #e8e8e8; border-radius:8px; font-size:13px; text-align:center;">
                        </div>
                        <div class="wjx-row">
                            <span class="wjx-label">🎲 随机延迟抖动</span>
                            <label class="wjx-toggle"><input type="checkbox" id="cfg-random-delay" checked><span class="wjx-slider"></span></label>
                        </div>
                    </div>

                    <!-- 选择题策略 -->
                    <div class="wjx-section">
                        <div class="wjx-section-title">选择题策略</div>
                        <div class="wjx-row">
                            <span class="wjx-label">单选题</span>
                            <select id="cfg-radio" style="padding:5px 10px; border:1.5px solid #e8e8e8; border-radius:8px; font-size:12px; color:#374151; background:#fff;">
                                <option value="random">随机</option>
                                <option value="middle">中间</option>
                                <option value="first">第一个</option>
                                <option value="last">最后一个</option>
                            </select>
                        </div>
                        <div class="wjx-row" style="flex-wrap:wrap; gap:8px;">
                            <span class="wjx-label">多选题选项数</span>
                            <div style="display:flex; align-items:center; gap:6px;">
                                <input type="number" id="cfg-cb-min" value="1" min="1" max="8" style="width:50px; padding:5px; border:1.5px solid #e8e8e8; border-radius:8px; font-size:12px; text-align:center;">
                                <span style="font-size:12px; color:#9ca3af;">至</span>
                                <input type="number" id="cfg-cb-max" value="3" min="1" max="8" style="width:50px; padding:5px; border:1.5px solid #e8e8e8; border-radius:8px; font-size:12px; text-align:center;">
                            </div>
                        </div>
                    </div>

                    <!-- 填空题配置区 -->
                    <div class="wjx-section">
                        <div class="wjx-section-title">填空题备选池</div>

                        <!-- AI 提示词卡片（分析后显示） -->
                        <div id="wjx-ai-panel" style="display:none; margin-bottom:12px;">
                            <div style="background:linear-gradient(135deg,#f0f4ff,#f5f0ff); border:1.5px solid #c7d2fe; border-radius:12px; padding:12px 14px;">
                                <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:8px;">
                                    <div style="font-size:12px; font-weight:700; color:#5b6cf8; display:flex; align-items:center; gap:5px;">
                                        ✨ 大模型提示词
                                    </div>
                                    <button id="btn-copy-prompt" class="wjx-btn" style="padding:4px 10px; background:#5b6cf8; color:#fff; border-radius:7px; font-size:11px; font-weight:700;">
                                        📋 复制
                                    </button>
                                </div>
                                <div style="font-size:11px; color:#6b7280; margin-bottom:8px; line-height:1.5;">
                                    将下方提示词发给 ChatGPT / Claude / 任意大模型，把它返回的 JSON 粘贴进输入框后点「应用」。
                                </div>
                                <textarea id="wjx-prompt-text" readonly style="width:100%; height:90px; border:1.5px solid #c7d2fe; border-radius:8px; padding:8px; font-size:10px; font-family:monospace; background:#fff; resize:none; color:#374151; line-height:1.5; box-sizing:border-box;"></textarea>

                                <!-- 粘贴 AI 回复区 -->
                                <div style="margin-top:10px; padding-top:10px; border-top:1px dashed #c7d2fe;">
                                    <div style="font-size:11px; color:#6b7280; margin-bottom:6px; font-weight:600;">📥 粘贴大模型回复的 JSON：</div>
                                    <textarea id="wjx-ai-reply" placeholder='粘贴 AI 返回的 JSON 在这里...' style="width:100%; height:80px; border:1.5px solid #e8e8e8; border-radius:8px; padding:8px; font-size:10px; font-family:monospace; resize:none; color:#374151; line-height:1.5; box-sizing:border-box; transition:border-color .2s;"></textarea>
                                    <button id="btn-apply-ai" class="wjx-btn" style="width:100%; margin-top:6px; padding:8px; background:linear-gradient(135deg,#5b6cf8,#8b5cf6); color:#fff; border-radius:8px; font-size:12px; font-weight:700;">
                                        ✅ 应用 AI 配置
                                    </button>
                                </div>
                            </div>
                        </div>

                        <div id="wjx-text-pools">
                            <div style="text-align:center; padding:20px; color:#d1d5db; font-size:12px;">
                                点击「分析问卷」自动识别填空题
                            </div>
                        </div>
                    </div>

                    <!-- 操作区 -->
                    <div style="display:flex; gap:8px; margin-bottom:10px;">
                        <button id="btn-analyze" class="wjx-btn" style="flex:1; padding:10px; background:#f0f4ff; color:#5b6cf8; border-radius:10px; font-size:13px; border:1.5px solid #c7d2fe;">🔍 分析问卷</button>
                        <button id="btn-save" class="wjx-btn" style="flex:1; padding:10px; background:#f0fdf4; color:#16a34a; border-radius:10px; font-size:13px; border:1.5px solid #bbf7d0;">💾 保存配置</button>
                    </div>
                    <button id="btn-start" class="wjx-btn" style="width:100%; padding:13px; background:linear-gradient(135deg,#5b6cf8,#8b5cf6); color:#fff; border-radius:12px; font-size:14px; font-weight:700; letter-spacing:.5px; margin-bottom:8px; box-shadow:0 4px 15px rgba(91,108,248,.35);">
                        🚀 开始答题
                    </button>
                    ${isVerify ? `<button id="btn-force" class="wjx-btn" style="width:100%; padding:11px; background:#fff7ed; color:#ea580c; border-radius:10px; font-size:13px; font-weight:600; border:1.5px solid #fed7aa; margin-bottom:8px;">⚡ 强制开始（忽略验证页判断）</button>` : ''}
                    <button id="btn-stop" class="wjx-btn" style="display:none; width:100%; padding:13px; background:#fee2e2; color:#dc2626; border-radius:12px; font-size:14px; font-weight:700;">⏹ 停止</button>

                    <!-- 重置 -->
                    <div style="text-align:center; margin-top:10px;">
                        <button id="btn-reset" class="wjx-btn" style="padding:6px 16px; background:transparent; color:#9ca3af; border:none; font-size:12px; text-decoration:underline;">重置所有配置</button>
                    </div>
                </div>
            </div>

            <!-- 悬浮触发按钮（折叠后显示） -->
            <button id="wjx-fab" style="display:none; position:absolute; top:0; right:0; width:48px; height:48px; background:linear-gradient(135deg,#5b6cf8,#8b5cf6); border:none; border-radius:14px; cursor:pointer; color:#fff; font-size:20px; box-shadow:0 4px 18px rgba(91,108,248,.45); pointer-events:auto; transition:transform .2s;" title="展开">🤖</button>
        `;

        document.body.appendChild(panel);
        panelCreated = true;

        // 更新提交按钮状态
        refreshSubmitStatus();
        // 恢复配置到UI
        restoreUI();
        // 绑定事件
        bindEvents(isVerify);

        console.log('✅ 问卷星智能答题器 v4.0 已加载');
    }

    // ==================== AI 提示词生成 ====================

    function generateAIPrompt(questions) {
        const typeNames = { radio: '单选题', checkbox: '多选题', matrix: '矩阵题', scale: '量表题', text: '填空题' };

        let prompt = `你是一个问卷填写助手。以下是一份问卷的结构，请根据题目内容为每道题提供合理的回答建议。\n\n`;
        prompt += `【问卷结构】\n`;
        prompt += `共 ${questions.length} 道题，其中填空题 ${questions.filter(q => q.type === 'text').length} 道，选择题 ${questions.filter(q => ['radio','checkbox'].includes(q.type)).length} 道。\n\n`;

        questions.forEach(q => {
            const typeName = typeNames[q.type] || '未知题型';
            prompt += `---\n`;
            prompt += `题号：${q.number}（${typeName}）\n`;
            prompt += `题目：${q.text || '（无题目文字）'}\n`;

            if (q.type === 'text') {
                prompt += `→ 请为此填空题提供 3~5 个备选答案（将被随机抽取填入）\n`;
            } else if (q.type === 'radio' || q.type === 'checkbox') {
                if (q.options && q.options.length) {
                    const opts = q.options.map((o, i) => `  [${i}] ${o.text || o.label || ''}`).join('\n');
                    prompt += `选项：\n${opts}\n`;
                    if (q.type === 'radio') {
                        prompt += `→ 请指定应选哪个选项（填序号，如 0 表示第一个）\n`;
                    } else {
                        prompt += `→ 请指定应选哪几个选项（填序号列表，如 [0,2]）\n`;
                    }
                }
            } else if (q.type === 'matrix') {
                if (q.options && q.options.length) {
                    const rows = q.options.map((o, i) => `  行${i + 1}：${o.label || ''}`).join('\n');
                    prompt += `矩阵行：\n${rows}\n`;
                    prompt += `→ 请为每行指定应选的列序号（如 [2,1,3] 表示三行各选第几列）\n`;
                }
            } else if (q.type === 'scale' || q.type === 'matrix') {
                if (q.options && q.options.length) {
                    prompt += `刻度范围：${q.options.length} 档（0 = 最低，${q.options.length - 1} = 最高）\n`;
                    prompt += `→ 请指定应选哪一档（填序号）\n`;
                }
            }
            prompt += `\n`;
        });

        prompt += `---\n【回复格式要求】\n`;
        prompt += `请严格按以下 JSON 格式回复，方便我直接导入配置：\n\n`;
        prompt += `\`\`\`json\n`;
        prompt += `{\n`;
        prompt += `  "textPools": {\n`;
        prompt += `    "题号": ["备选答案1", "备选答案2", "备选答案3"]\n`;
        prompt += `  },\n`;
        prompt += `  "choiceConfig": {\n`;
        prompt += `    "题号": { "type": "fixed", "value": 选项序号 },\n`;
        prompt += `    "题号": { "type": "fixed", "value": [序号1, 序号2] }\n`;
        prompt += `  }\n`;
        prompt += `}\n`;
        prompt += `\`\`\`\n\n`;
        prompt += `说明：\n`;
        prompt += `- textPools 中 key 是填空题题号，value 是备选答案数组（随机抽一个填入）\n`;
        prompt += `- choiceConfig 中 key 是选择题题号，单选填单个数字，多选填数字数组\n`;
        prompt += `- 如果某题保持随机，不用在 choiceConfig 中列出\n`;
        prompt += `- 矩阵题 value 用数组，每个元素对应一行应选的列序号\n`;

        return prompt;
    }

    function applyAIResponse(jsonText) {
        try {
            // 支持带 ```json ``` 包裹的格式
            const cleaned = jsonText.replace(/```json\s*/g, '').replace(/```\s*/g, '').trim();
            const data = JSON.parse(cleaned);
            let applied = 0;

            if (data.textPools && typeof data.textPools === 'object') {
                for (const [num, pool] of Object.entries(data.textPools)) {
                    if (Array.isArray(pool) && pool.length > 0) {
                        CONFIG.textPools[parseInt(num)] = pool.map(String);
                        applied++;
                    }
                }
            }
            if (data.choiceConfig && typeof data.choiceConfig === 'object') {
                for (const [num, cfg] of Object.entries(data.choiceConfig)) {
                    CONFIG.choiceConfig.byId[parseInt(num)] = cfg;
                    applied++;
                }
            }
            return { ok: true, count: applied };
        } catch (e) {
            return { ok: false, error: e.message };
        }
    }

    function refreshSubmitStatus() {
        const textEl = document.getElementById('wjx-submit-text');
        const forgetBtn = document.getElementById('btn-forget-submit');
        if (!textEl) return;
        const btn = findSubmitButton();
        if (CONFIG.global.submitButtonSelector && btn) {
            textEl.textContent = `✅ 已记忆: ${CONFIG.global.submitButtonText || CONFIG.global.submitButtonSelector}`;
            textEl.style.color = '#16a34a';
            if (forgetBtn) forgetBtn.style.display = 'block';
        } else if (btn) {
            textEl.textContent = '✅ 自动找到提交按钮';
            textEl.style.color = '#16a34a';
            if (forgetBtn) forgetBtn.style.display = 'none';
        } else {
            textEl.textContent = '⚠️ 未检测到提交按钮';
            textEl.style.color = '#d97706';
            if (forgetBtn) forgetBtn.style.display = 'none';
        }
    }

    function renderTextPools(questions) {
        const container = document.getElementById('wjx-text-pools');
        if (!container) return;
        const textQs = questions.filter(q => q.type === 'text');
        if (!textQs.length) {
            container.innerHTML = `<div style="text-align:center; padding:16px; color:#d1d5db; font-size:12px;">未检测到填空题</div>`;
            return;
        }
        container.innerHTML = '';
        textQs.forEach(q => {
            const pool = CONFIG.textPools[q.number] || [];
            const card = document.createElement('div');
            card.className = 'wjx-question-card';
            card.dataset.qnum = q.number;

            const shortText = q.text.length > 40 ? q.text.substring(0, 40) + '…' : q.text;

            card.innerHTML = `
                <div class="wjx-q-header">
                    <div class="wjx-q-num">${q.number}</div>
                    <div class="wjx-q-text">${shortText || '（填空题）'}</div>
                </div>
                <div class="pool-items" id="pool-${q.number}"></div>
                <div style="margin-top:6px;">
                    <button class="wjx-add-btn" onclick="window._wjxAddPoolItem(${q.number})">＋ 添加答案</button>
                </div>
            `;
            container.appendChild(card);

            const itemsContainer = card.querySelector('.pool-items');
            const renderItems = (items) => {
                itemsContainer.innerHTML = '';
                if (!items.length) {
                    const placeholder = document.createElement('div');
                    placeholder.style.cssText = 'font-size:11px; color:#d1d5db; padding:4px 0; margin-bottom:4px;';
                    placeholder.textContent = '点击"添加答案"配置备选池';
                    itemsContainer.appendChild(placeholder);
                    return;
                }
                items.forEach((val, idx) => {
                    const row = document.createElement('div');
                    row.className = 'wjx-pool-item';
                    row.innerHTML = `
                        <input type="text" value="${escapeHtml(val)}" placeholder="备选答案 ${idx + 1}" data-idx="${idx}">
                        <button class="wjx-del-btn" title="删除">✕</button>
                    `;
                    row.querySelector('input').addEventListener('input', function () {
                        if (!CONFIG.textPools[q.number]) CONFIG.textPools[q.number] = [];
                        CONFIG.textPools[q.number][idx] = this.value;
                    });
                    row.querySelector('.wjx-del-btn').addEventListener('click', () => {
                        CONFIG.textPools[q.number].splice(idx, 1);
                        renderItems(CONFIG.textPools[q.number]);
                    });
                    itemsContainer.appendChild(row);
                });
            };

            if (!CONFIG.textPools[q.number]) CONFIG.textPools[q.number] = [...pool];
            renderItems(CONFIG.textPools[q.number]);

            window._wjxAddPoolItem = function (num) {
                if (!CONFIG.textPools[num]) CONFIG.textPools[num] = [];
                CONFIG.textPools[num].push('');
                const c = document.getElementById(`pool-${num}`);
                const qObj = questions.find(x => x.number === num);
                if (c && qObj) {
                    const poolCard = document.querySelector(`.wjx-question-card[data-qnum="${num}"]`);
                    if (poolCard) {
                        const poolContainer = poolCard.querySelector('.pool-items');
                        const newRow = document.createElement('div');
                        newRow.className = 'wjx-pool-item';
                        const newIdx = CONFIG.textPools[num].length - 1;
                        newRow.innerHTML = `
                            <input type="text" value="" placeholder="备选答案 ${newIdx + 1}" data-idx="${newIdx}">
                            <button class="wjx-del-btn" title="删除">✕</button>
                        `;
                        newRow.querySelector('input').addEventListener('input', function () {
                            CONFIG.textPools[num][newIdx] = this.value;
                        });
                        newRow.querySelector('.wjx-del-btn').addEventListener('click', () => {
                            CONFIG.textPools[num].splice(newIdx, 1);
                            renderTextPools(questions);
                        });
                        // Remove placeholder if exists
                        const placeholder = poolContainer.querySelector('div');
                        if (placeholder && placeholder.textContent.includes('添加')) poolContainer.removeChild(placeholder);
                        poolContainer.appendChild(newRow);
                        newRow.querySelector('input').focus();
                    }
                }
            };
        });
    }

    function escapeHtml(str) {
        return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
    }

    function bindEvents(isVerify) {
        const $ = id => document.getElementById(id);

        // 自动返回开关 → 显示/隐藏延迟行
        const autoReturnChk = $('cfg-auto-return');
        if (autoReturnChk) {
            autoReturnChk.addEventListener('change', function () {
                const row = $('wjx-return-delay-row');
                if (row) row.style.display = this.checked ? '' : 'none';
            });
        }

        // 折叠/展开
        const collapseBtn = $('wjx-collapse');
        const fab = $('wjx-fab');
        const mainPanel = $('wjx-main');
        let collapsed = false;
        if (collapseBtn) {
            collapseBtn.addEventListener('click', () => {
                collapsed = true;
                mainPanel.style.display = 'none';
                fab.style.display = 'flex';
                fab.style.alignItems = 'center';
                fab.style.justifyContent = 'center';
            });
        }
        if (fab) {
            fab.addEventListener('click', () => {
                collapsed = false;
                mainPanel.style.display = '';
                fab.style.display = 'none';
            });
        }

        // 清除记忆按钮
        const forgetBtn = $('btn-forget-submit');
        if (forgetBtn) {
            forgetBtn.addEventListener('click', () => {
                CONFIG.global.submitButtonSelector = null;
                CONFIG.global.submitButtonText = null;
                saveConfig();
                refreshSubmitStatus();
                showStatus('已清除提交按钮记忆', 'info');
            });
        }

        // 分析按钮
        const analyzeBtn = $('btn-analyze');
        if (analyzeBtn) {
            analyzeBtn.addEventListener('click', () => {
                const questions = analyzeQuestions();
                renderTextPools(questions);

                // 生成并展示 AI 提示词
                const prompt = generateAIPrompt(questions);
                const promptText = $('wjx-prompt-text');
                if (promptText) promptText.value = prompt;
                const aiPanel = $('wjx-ai-panel');
                if (aiPanel) aiPanel.style.display = 'block';

                const textCount = questions.filter(q => q.type === 'text').length;
                const choiceCount = questions.filter(q => ['radio','checkbox','matrix','scale'].includes(q.type)).length;
                showStatus(`分析完成：${questions.length} 题（填空 ${textCount}，选择 ${choiceCount}）`, 'success');
            });
        }

        // 复制提示词
        const copyPromptBtn = $('btn-copy-prompt');
        if (copyPromptBtn) {
            copyPromptBtn.addEventListener('click', () => {
                const text = $('wjx-prompt-text');
                if (!text) return;
                navigator.clipboard.writeText(text.value).then(() => {
                    copyPromptBtn.textContent = '✅ 已复制';
                    setTimeout(() => { copyPromptBtn.textContent = '📋 复制'; }, 2000);
                }).catch(() => {
                    // fallback
                    text.select();
                    document.execCommand('copy');
                    copyPromptBtn.textContent = '✅ 已复制';
                    setTimeout(() => { copyPromptBtn.textContent = '📋 复制'; }, 2000);
                });
            });
        }

        // 应用 AI 回复
        const applyAIBtn = $('btn-apply-ai');
        if (applyAIBtn) {
            applyAIBtn.addEventListener('click', () => {
                const replyText = $('wjx-ai-reply');
                if (!replyText || !replyText.value.trim()) {
                    showStatus('请先粘贴大模型的 JSON 回复', 'error');
                    return;
                }
                const result = applyAIResponse(replyText.value);
                if (result.ok) {
                    saveConfig();
                    // 重新渲染填空池（展示新配置）
                    const questions = analyzeQuestions();
                    renderTextPools(questions);
                    replyText.value = '';
                    replyText.style.borderColor = '#86efac';
                    setTimeout(() => { replyText.style.borderColor = ''; }, 1500);
                    showStatus(`✅ 成功应用 ${result.count} 项配置`, 'success');
                } else {
                    replyText.style.borderColor = '#fca5a5';
                    setTimeout(() => { replyText.style.borderColor = ''; }, 1500);
                    showStatus(`❌ JSON 解析失败：${result.error}`, 'error');
                }
            });
        }

        // 保存
        const saveBtn = $('btn-save');
        if (saveBtn) {
            saveBtn.addEventListener('click', () => {
                updateConfigFromUI();
                showStatus(saveConfig() ? '✅ 配置已保存' : '❌ 保存失败', saveConfig() ? 'success' : 'error');
            });
        }

        // 开始
        const startBtn = $('btn-start');
        if (startBtn) {
            startBtn.addEventListener('click', () => {
                updateConfigFromUI();
                saveConfig();
                autoFill();
            });
        }

        // 强制开始
        const forceBtn = $('btn-force');
        if (forceBtn) {
            forceBtn.addEventListener('click', () => {
                updateConfigFromUI();
                saveConfig();
                showStatus('强制开始答题...', 'info');
                autoFill();
            });
        }

        // 停止
        const stopBtn = $('btn-stop');
        if (stopBtn) {
            stopBtn.addEventListener('click', () => {
                shouldStop = true;
                isRunning = false;
                updateStartButton(false);
                showStatus('已停止', 'error');
            });
        }

        // 重置
        const resetBtn = $('btn-reset');
        if (resetBtn) {
            resetBtn.addEventListener('click', () => {
                if (!confirm('确定重置所有配置？此操作不可恢复。')) return;
                localStorage.removeItem(STORAGE_KEY);
                CONFIG = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
                restoreUI();
                const container = $('wjx-text-pools');
                if (container) container.innerHTML = `<div style="text-align:center; padding:20px; color:#d1d5db; font-size:12px;">点击「分析问卷」自动识别填空题</div>`;
                showStatus('配置已重置', 'info');
            });
        }
    }

    function updateConfigFromUI() {
        const $ = id => document.getElementById(id);
        if ($('cfg-auto-submit'))   CONFIG.global.autoSubmit   = $('cfg-auto-submit').checked;
        if ($('cfg-auto-return'))   CONFIG.global.autoReturn   = $('cfg-auto-return').checked;
        if ($('cfg-return-delay'))  CONFIG.global.returnDelay  = (parseInt($('cfg-return-delay').value) || 2) * 1000;
        if ($('cfg-delay'))         CONFIG.global.delayBetweenQuestions = parseInt($('cfg-delay').value) || 700;
        if ($('cfg-random-delay'))  CONFIG.global.randomDelay  = $('cfg-random-delay').checked;
        if ($('cfg-radio'))         CONFIG.choiceConfig.default.radio = { type: $('cfg-radio').value };
        if ($('cfg-cb-min') && $('cfg-cb-max')) {
            CONFIG.choiceConfig.default.checkbox = {
                type: 'random',
                minSelect: parseInt($('cfg-cb-min').value) || 1,
                maxSelect: parseInt($('cfg-cb-max').value) || 3,
            };
        }
    }

    function restoreUI() {
        const $ = id => document.getElementById(id);
        if ($('cfg-auto-submit'))  $('cfg-auto-submit').checked  = CONFIG.global.autoSubmit;
        if ($('cfg-auto-return'))  {
            $('cfg-auto-return').checked = CONFIG.global.autoReturn;
            const delayRow = $('wjx-return-delay-row');
            if (delayRow) delayRow.style.display = CONFIG.global.autoReturn ? '' : 'none';
        }
        if ($('cfg-return-delay')) $('cfg-return-delay').value   = CONFIG.global.returnDelay / 1000;
        if ($('cfg-delay'))        $('cfg-delay').value          = CONFIG.global.delayBetweenQuestions;
        if ($('cfg-random-delay')) $('cfg-random-delay').checked = CONFIG.global.randomDelay;
        if ($('cfg-radio') && CONFIG.choiceConfig.default.radio) $('cfg-radio').value = CONFIG.choiceConfig.default.radio.type;
        if ($('cfg-cb-min'))       $('cfg-cb-min').value         = CONFIG.choiceConfig.default.checkbox.minSelect;
        if ($('cfg-cb-max'))       $('cfg-cb-max').value         = CONFIG.choiceConfig.default.checkbox.maxSelect;
    }

    function updateStartButton(running) {
        const start = document.getElementById('btn-start');
        const stop  = document.getElementById('btn-stop');
        const force = document.getElementById('btn-force');
        if (start) {
            start.style.display = running ? 'none' : 'block';
            if (running) start.classList.add('wjx-running');
            else start.classList.remove('wjx-running');
        }
        if (stop)  stop.style.display = running ? 'block' : 'none';
        if (force) force.style.display = running ? 'none' : 'block';
    }

    function showStatus(msg, type) {
        const el = document.getElementById('wjx-status');
        if (!el) return;
        const colors = { success: '#d1fae5', error: '#fee2e2', info: 'rgba(255,255,255,.15)', warning: '#fef3c7' };
        const textColors = { success: '#065f46', error: '#991b1b', info: '#fff', warning: '#92400e' };
        el.textContent = msg;
        el.style.display = 'block';
        el.style.background = colors[type] || colors.info;
        el.style.color = textColors[type] || textColors.info;
        clearTimeout(el._timer);
        el._timer = setTimeout(() => { el.style.display = 'none'; }, type === 'error' ? 8000 : 5000);
    }

    // ==================== 完成页 ====================

    function handleCompletePage() {
        if (!document.body) { setTimeout(handleCompletePage, 300); return; }

        // 面板显示完成状态
        createCompletePanel();

        if (CONFIG.global.autoReturn) {
            const sec = Math.ceil(CONFIG.global.returnDelay / 1000);
            showCompleteStatus(`✅ 提交完成，${sec} 秒后自动返回问卷...`);
            setTimeout(() => {
                if (originalFormUrl && originalFormUrl !== window.location.href) {
                    window.location.href = originalFormUrl;
                } else if (window.history.length > 1) {
                    window.history.back();
                } else {
                    const params = new URLSearchParams(window.location.search);
                    const id = params.get('activityid') || params.get('activityId');
                    if (id) window.location.href = `https://v.wjx.cn/vm/${id}.aspx`;
                    else window.location.reload();
                }
            }, CONFIG.global.returnDelay);
        }
    }

    let _completeStatusEl = null;
    function showCompleteStatus(msg) {
        if (_completeStatusEl) _completeStatusEl.textContent = msg;
    }

    function createCompletePanel() {
        if (!document.body) return;
        const panel = document.createElement('div');
        panel.style.cssText = `
            position:fixed; top:20px; right:20px; width:300px; z-index:2147483647;
            background:#fff; border-radius:16px;
            box-shadow:0 20px 60px rgba(0,0,0,.15), 0 4px 16px rgba(91,108,248,.12);
            border:1.5px solid rgba(91,108,248,.2); overflow:hidden;
            font-family:'Noto Sans SC',system-ui,sans-serif;
        `;
        panel.innerHTML = `
            <div style="background:linear-gradient(135deg,#5b6cf8,#8b5cf6); padding:18px 20px;">
                <div style="color:#fff; font-size:15px; font-weight:700;">✅ 问卷提交完成</div>
            </div>
            <div style="padding:16px;">
                <div id="wjx-complete-status" style="font-size:13px; color:#6b7280; margin-bottom:14px; line-height:1.6;">
                    ${CONFIG.global.autoReturn ? `正在准备返回...` : `问卷已成功提交！`}
                </div>
                ${CONFIG.global.autoReturn ? `
                <button id="wjx-return-now" style="width:100%; padding:10px; background:linear-gradient(135deg,#5b6cf8,#8b5cf6); color:#fff; border:none; border-radius:10px; cursor:pointer; font-size:13px; font-weight:700;">
                    🔄 立即返回问卷
                </button>` : ''}
            </div>
        `;
        document.body.appendChild(panel);
        _completeStatusEl = panel.querySelector('#wjx-complete-status');

        const returnNow = panel.querySelector('#wjx-return-now');
        if (returnNow) {
            returnNow.addEventListener('click', () => {
                if (originalFormUrl && originalFormUrl !== window.location.href) {
                    window.location.href = originalFormUrl;
                } else {
                    window.history.back();
                }
            });
        }
    }

    // ==================== 初始化 ====================

    function init() {
        const pageType = detectPageType();
        console.log(`🤖 问卷星智能答题器 v4.0 — 页面: ${pageType}`);

        loadConfig();

        if (pageType === PAGE_TYPES.COMPLETE) {
            handleCompletePage();
            return;
        }

        if (pageType === PAGE_TYPES.VERIFY) {
            setTimeout(() => createConfigPanel(true), 1000);
            return;
        }

        // 问卷页：记录当前URL供完成页跳回
        originalFormUrl = window.location.href;
        localStorage.setItem(URL_STORAGE_KEY, originalFormUrl);

        // 问卷页
        const setup = () => {
            setTimeout(() => {
                createConfigPanel(false);

                // 如果有已保存配置，自动分析并判断是否直接开始
                const questions = analyzeQuestions();
                if (questions.length > 0) {
                    // 渲染填空题池（使用已保存的配置）
                    renderTextPools(questions);

                    // 如果有配置且满足自动提交条件，延迟自动开始
                    if (hasValidConfig() && CONFIG.global.autoSubmit) {
                        console.log('✅ 检测到有效配置，5秒后自动开始...');
                        showStatus('检测到已保存配置，5秒后自动开始...', 'info');
                        setTimeout(() => {
                            if (!isRunning) autoFill();
                        }, 5000);
                    }
                }
            }, 1200);
        };

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', setup);
        } else if (document.body) {
            setup();
        } else {
            const t = setInterval(() => { if (document.body) { clearInterval(t); setup(); } }, 100);
        }
    }

    init();
})();
