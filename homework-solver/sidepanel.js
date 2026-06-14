let history           = [];
let busy              = false;
let currentPort       = null;
let currentProgressEl = null;

const $ = id => document.getElementById(id);

// ─── Boot ─────────────────────────────────────────────────────────────────────

async function init() {
  const { claudeApiKey } = await chrome.storage.local.get('claudeApiKey');
  showScreen(claudeApiKey ? 'main' : 'setup');
}

function showScreen(name) {
  $('setup').classList.toggle('hidden', name !== 'setup');
  $('main').classList.toggle('hidden',  name !== 'main');
}

// ─── Setup ────────────────────────────────────────────────────────────────────

$('key-save').addEventListener('click', async () => {
  const key = $('key-input').value.trim();
  if (!key.startsWith('sk-ant')) { showKeyError('Key should start with sk-ant...'); return; }
  await chrome.storage.local.set({ claudeApiKey: key });
  showScreen('main');
});
$('key-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('key-save').click(); });
$('settings-btn').addEventListener('click', () => { $('key-input').value = ''; showScreen('setup'); });

// ─── Solve (port-based, streams progress) ─────────────────────────────────────

$('solve-btn').addEventListener('click', async () => {
  // If already solving, this button acts as Stop
  if (busy) {
    // Immediately update UI — don't wait for the port disconnect event
    if (currentProgressEl && !currentProgressEl.dataset.done) {
      setProgressHeader(currentProgressEl, 'Stopped.');
      currentProgressEl.dataset.done = 'true';
    }
    setBusy(false);
    // Disconnect port — aborts any in-flight Claude fetch in background
    if (currentPort) { currentPort.disconnect(); currentPort = null; }
    return;
  }

  const tab = await getActiveTab();
  if (!tab?.url?.includes('physics-mastering.pearson.com') &&
      !tab?.url?.includes('masteringphysics.com')) {
    addBubble('ai err', 'Navigate to a Mastering Physics page first.');
    return;
  }

  setBusy(true);
  history = [];

  const solvedParts = [];
  currentProgressEl = createProgressBlock();
  const progressEl  = currentProgressEl;

  currentPort = chrome.runtime.connect({ name: 'solve' });

  currentPort.onMessage.addListener(msg => {
    handleProgress(msg, progressEl, solvedParts);
  });

  currentPort.onDisconnect.addListener(() => {
    currentPort = null;
    if (!progressEl.dataset.done) {
      setProgressHeader(progressEl, 'Stopped.');
      progressEl.dataset.done = 'true';
    }
    setBusy(false);
  });

  currentPort.postMessage({ action: 'start-solve', tabId: tab.id });
});

function handleProgress(msg, el, solvedParts) {
  switch (msg.type) {
    case 'start':
      // header already shown
      break;

    case 'solving':
      appendLine(el, 'part-header', msg.part);
      break;

    case 'attempt':
      if (msg.explanation) {
        appendLine(el, 'explanation-line', msg.explanation);
      }
      appendLine(el, 'attempt-line',
        `${msg.attempt > 1 ? `Retry ${msg.attempt}` : 'Answer'}: ${msg.answer}`
      );
      break;

    case 'correct':
      appendLine(el, 'correct-line', `✓ Correct  —  ${msg.answer}`);
      solvedParts.push({ part: msg.part, answer: msg.answer });
      break;

    case 'incorrect':
      appendLine(el, 'incorrect-line',
        `✗ Incorrect${msg.feedback ? ' — ' + msg.feedback : ''}`
      );
      break;

    case 'waiting':
      appendLine(el, 'wait-line', msg.message);
      break;

    case 'warn':
      appendLine(el, 'warn-line', msg.message);
      break;

    case 'failed':
      appendLine(el, 'failed-line', `Failed: ${msg.message}`);
      setProgressHeader(el, `Stopped on ${msg.part}`);
      el.dataset.done = 'true';
      setBusy(false);
      break;

    case 'error':
      appendLine(el, 'error-line', msg.message);
      setProgressHeader(el, 'Error');
      el.dataset.done = 'true';
      setBusy(false);
      break;

    case 'done': {
      setProgressHeader(el, msg.message);
      el.dataset.done = 'true';
      currentProgressEl = null;
      setBusy(false);
      // Store solved answers in history for follow-up chat
      if (solvedParts.length) {
        const summary = solvedParts.map(p => `${p.part}: ${p.answer}`).join('\n');
        history = [
          { role: 'user',      content: 'Solve this Mastering Physics assignment.' },
          { role: 'assistant', content: `I solved the following:\n${summary}` }
        ];
      }
      break;
    }
  }

  $('messages').scrollTop = $('messages').scrollHeight;
}

// ─── Chat ─────────────────────────────────────────────────────────────────────

$('send-btn').addEventListener('click', sendChat);
$('chat-input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
});

async function sendChat() {
  const input = $('chat-input');
  const text  = input.value.trim();
  if (!text || busy) return;

  input.value = '';
  addBubble('user', esc(text));
  setBusy(true);

  const loading = addBubble('ai', '<span class="spinner"></span> Thinking…');

  try {
    const tab    = await getActiveTab();
    const result = await chrome.runtime.sendMessage({ action: 'chat', tabId: tab.id, message: text, history });
    loading.remove();
    if (!result.ok) throw new Error(result.error);
    addBubble('ai', formatChat(result.text));
    history = result.newHistory;
  } catch (err) {
    loading.remove();
    addBubble('ai err', `Error: ${esc(err.message)}`);
  } finally {
    setBusy(false);
    input.focus();
  }
}

// ─── UI helpers ───────────────────────────────────────────────────────────────

function createProgressBlock() {
  const el = addBubble('ai progress-block', `
    <div class="pb-header"><span class="spinner"></span> Solving assignment…</div>
    <div class="pb-log"></div>
  `);
  return el;
}

function appendLine(containerEl, cls, text) {
  const log  = containerEl.querySelector('.pb-log');
  const line = document.createElement('div');
  line.className = `pb-line ${cls}`;
  line.textContent = text;
  log.appendChild(line);
}

function setProgressHeader(containerEl, text) {
  containerEl.querySelector('.pb-header').textContent = text;
}

function addBubble(classes, html) {
  const wrap = $('messages');
  const div  = document.createElement('div');
  div.className = `msg ${classes}`;
  div.innerHTML  = html;
  wrap.appendChild(div);
  wrap.scrollTop = wrap.scrollHeight;
  return div;
}

function formatChat(text) {
  return esc(text)
    .replace(/\n/g, '<br>')
    .replace(/\*\*(.*?)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code style="background:#21262d;padding:1px 4px;border-radius:3px;font-size:11px">$1</code>');
}

function setBusy(state) {
  busy = state;
  const btn = $('solve-btn');
  btn.disabled = false; // always clickable — acts as Stop when busy
  if (state) {
    btn.textContent = 'Stop';
    btn.classList.add('stop-mode');
  } else {
    btn.textContent = 'Solve';
    btn.classList.remove('stop-mode');
  }
  $('chat-input').disabled = state;
  $('send-btn').disabled   = state;
}

function showKeyError(msg) {
  const el = $('key-error');
  el.textContent = msg;
  el.classList.remove('hidden');
  setTimeout(() => el.classList.add('hidden'), 3000);
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function esc(s) {
  if (!s) return '';
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

init();
