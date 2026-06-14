let history = [];
let busy = false;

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

// ─── Setup screen ─────────────────────────────────────────────────────────────

$('key-save').addEventListener('click', async () => {
  const key = $('key-input').value.trim();
  if (!key.startsWith('sk-ant')) {
    showKeyError('Key should start with sk-ant...');
    return;
  }
  await chrome.storage.local.set({ claudeApiKey: key });
  showScreen('main');
});

$('key-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') $('key-save').click();
});

$('settings-btn').addEventListener('click', () => {
  $('key-input').value = '';
  showScreen('setup');
});

// ─── Solve ────────────────────────────────────────────────────────────────────

$('solve-btn').addEventListener('click', async () => {
  if (busy) return;

  const tab = await getActiveTab();
  if (!tab?.url?.includes('physics-mastering.pearson.com') &&
      !tab?.url?.includes('masteringphysics.com')) {
    addMsg('ai err', 'Please navigate to a Mastering Physics problem page first.');
    return;
  }

  setBusy(true);
  history = [];
  const loading = addMsg('ai', '<span class="spinner"></span> Scanning page and solving…');

  try {
    const result = await chrome.runtime.sendMessage({ action: 'solve', tabId: tab.id });
    loading.remove();

    if (!result.ok) throw new Error(result.error);

    const { parsed, fillLog } = result;

    if (parsed?.questions?.length) {
      addMsg('ai', buildSolvedHTML(parsed, fillLog));
      history = [
        { role: 'user',      content: result.historyUserMsg },
        { role: 'assistant', content: result.historyAssistantMsg }
      ];
    } else {
      addMsg('ai', `<b>Solved</b><hr class="divider">${esc(parsed?.summary || 'Done — check the page.')}`);
    }
  } catch (err) {
    loading.remove();
    addMsg('ai err', `Error: ${esc(err.message)}`);
  } finally {
    setBusy(false);
  }
});

// ─── Chat ─────────────────────────────────────────────────────────────────────

$('send-btn').addEventListener('click', sendChat);
$('chat-input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); }
});

async function sendChat() {
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text || busy) return;

  input.value = '';
  addMsg('user', esc(text));
  setBusy(true);

  const loading = addMsg('ai', '<span class="spinner"></span> Thinking…');

  try {
    const tab = await getActiveTab();
    const result = await chrome.runtime.sendMessage({
      action: 'chat',
      tabId: tab.id,
      message: text,
      history
    });
    loading.remove();

    if (!result.ok) throw new Error(result.error);

    addMsg('ai', formatChatText(result.text));
    history = result.newHistory;
  } catch (err) {
    loading.remove();
    addMsg('ai err', `Error: ${esc(err.message)}`);
  } finally {
    setBusy(false);
    input.focus();
  }
}

// ─── UI helpers ───────────────────────────────────────────────────────────────

function buildSolvedHTML(parsed, fillLog) {
  const filledCount = fillLog.filter(f => f.ok).length;
  const total = parsed.questions.length;

  let html = `<div class="solved-header">Solved — ${filledCount}/${total} auto-filled</div>`;

  parsed.questions.forEach(q => {
    const ansStr = q.unit ? `${q.answer} ${q.unit}` : (q.answer || '—');
    const logEntry = fillLog.find(f => f.id === q.id);
    const filledTag = logEntry?.ok
      ? `<span class="q-filled"> ✓ filled</span>`
      : '';

    html += `<div class="q-block">`;
    html += `<div class="q-id">${esc(q.id || 'Question')}</div>`;
    html += `<div class="q-answer">${esc(ansStr)}${filledTag}</div>`;
    if (q.explanation) {
      html += `<div class="q-explanation" onclick="this.classList.toggle('expanded')">${esc(q.explanation)}</div>`;
    }
    html += `</div>`;
  });

  if (parsed.summary) {
    html += `<hr class="divider"><div class="summary-line">${esc(parsed.summary)}</div>`;
  }
  return html;
}

function formatChatText(text) {
  return esc(text)
    .replace(/\n/g, '<br>')
    .replace(/\*\*(.*?)\*\*/g, '<b>$1</b>')
    .replace(/`([^`]+)`/g, '<code style="background:#21262d;padding:1px 4px;border-radius:3px;font-size:11px">$1</code>');
}

function addMsg(classes, html) {
  const wrap = $('messages');
  const div = document.createElement('div');
  div.className = `msg ${classes}`;
  div.innerHTML = html;
  wrap.appendChild(div);
  wrap.scrollTop = wrap.scrollHeight;
  return div;
}

function setBusy(state) {
  busy = state;
  $('solve-btn').disabled = state;
  $('solve-btn').textContent = state ? 'Solving…' : 'Solve';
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

function esc(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

init();
