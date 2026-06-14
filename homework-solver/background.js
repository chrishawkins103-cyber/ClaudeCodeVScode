const CLAUDE_API = 'https://api.anthropic.com/v1/messages';
const MODEL = 'claude-sonnet-4-6';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ─── Prompts ──────────────────────────────────────────────────────────────────

const SOLVE_STEP_SYSTEM = `You are solving a homework assignment one part at a time. Parts unlock sequentially.

═══ GRAPHS & DIAGRAMS — read these carefully before anything else ═══
If you see a graph, diagram, or figure:
1. Read every axis label and its unit (e.g. "Time (s)", "Force (N)")
2. Read the scale: note the min, max, and tick spacing on each axis
3. Identify ALL key features: slopes, intercepts, peaks, plateaus, areas under the curve, asymptotes
4. Extract exact numeric values from the graph — do NOT estimate loosely
5. If the question asks about slope, calculate Δy/Δx from two clear grid points
6. State everything you read from the graph in your explanation before calculating

═══ SHOW ALL WORK ═══
In the "explanation" field, write out every step:
- List every given value (from the problem text AND from any graph)
- Write each equation used, then substitute numbers explicitly
- Show every intermediate calculation with units
- State the final answer with correct significant figures and units
- If you are unsure, say so and explain your best reasoning

═══ NEVER REPEAT A WRONG ANSWER ═══
The "tried_answers" field in the context lists every answer already submitted for this part — all were marked incorrect.
You MUST NOT suggest any answer from that list. Choose a completely different value or approach.
For multiple choice: if A and C were wrong, do not suggest A or C again — pick from the remaining options.

Return ONLY valid JSON, no prose:
{
  "activePart": "Part A",
  "type": "fill_blank|multiple_choice|select_all|ranking|expression|other",
  "answer": "single answer value (for select_all: comma-separated list)",
  "answers": ["for select_all ONLY — every option text that must be checked"],
  "unit": "m/s",
  "explanation": "Full step-by-step work — equations, substitutions, graph readings, intermediate results",
  "allComplete": false,
  "noActiveInput": false
}

Type guide:
- fill_blank: numeric input — value in answer, unit separately
- multiple_choice: radio buttons OR image/graph tiles, pick ONE
- select_all: checkboxes — put every correct option in the answers array
- expression: symbolic/math expression — put the expression string in answer
- ranking: drag-and-drop ordering — put the correct order in answer

═══ CRITICAL — GRAPHICAL MULTIPLE CHOICE ═══
When the answer choices are GRAPHS, DIAGRAMS, or IMAGES (not readable text):
• The choices are labeled A, B, C, D (or similar letters) — look for these labels
• Analyze each graph image carefully: axes, shape, slope, intercepts
• Decide which graph matches the physics scenario
• Put ONLY the single letter in the answer field: e.g. "answer": "C"
• Do NOT write "Graph C" or "option C" — just the bare letter: "C"
This is essential — the system selects the choice by that letter.

allComplete=true: every visible part shows a green checkmark or "Correct".
noActiveInput=true: no active unfilled input exists right now.
Be precise with significant figures and units.`;

const CHECK_RESULT_SYSTEM = `You are checking whether a Mastering Physics answer submission was accepted as correct.

Look at the screenshot taken immediately after submission and determine the result.

Return ONLY valid JSON:
{
  "isCorrect": false,
  "feedback": "exact feedback text visible on the page",
  "attemptsRemaining": null,
  "allComplete": false
}

isCorrect=true: green checkmark appears, "Correct!" badge, or the answer box is now locked/green.
isCorrect=false: red X, "Incorrect", "Try again", "Not quite", or the input is still editable.
feedback: quote any hint or error message shown (e.g. "Incorrect. Try again.", "Check your units.").
allComplete=true: EVERY part on the page now shows as correct/complete — there are no remaining unanswered questions. Set this whenever the entire assignment appears finished.`;

const CHAT_SYSTEM = `You are a homework tutor helping a student. Answer follow-up questions about solutions clearly and concisely, showing equations and reasoning where relevant.`;

// ─── Open side panel on icon click ───────────────────────────────────────────

chrome.action.onClicked.addListener(tab => {
  chrome.sidePanel.open({ windowId: tab.windowId });
});

// ─── Chat (regular request/response) ─────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      const { claudeApiKey } = await chrome.storage.local.get('claudeApiKey');
      if (!claudeApiKey) throw new Error('API key not set.');
      if (msg.action === 'chat') sendResponse(await doChat(msg, claudeApiKey));
    } catch (err) {
      sendResponse({ ok: false, error: err.message });
    }
  })();
  return true;
});

// ─── Sequential solve (port — streams progress back) ─────────────────────────

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'solve') return;

  let active = true;
  const aborter = new AbortController();

  // Abort any in-flight fetch immediately when the port closes
  port.onDisconnect.addListener(() => {
    active = false;
    aborter.abort();
  });

  port.onMessage.addListener(async msg => {
    if (msg.action !== 'start-solve') return;

    const { claudeApiKey } = await chrome.storage.local.get('claudeApiKey');
    if (!claudeApiKey) {
      port.postMessage({ type: 'error', message: 'API key not set — open settings and enter your key.' });
      return;
    }

    try {
      await doSolveSequential(
        msg.tabId,
        claudeApiKey,
        update => { if (active) port.postMessage(update); },
        () => !active,
        aborter.signal
      );
    } catch (err) {
      // AbortError means user clicked Stop — not a real error
      if (!aborter.signal.aborted && active) {
        port.postMessage({ type: 'error', message: err.message });
      }
    }
  });
});

// ─── Sequential solve loop ────────────────────────────────────────────────────

async function doSolveSequential(tabId, apiKey, send, shouldStop = () => false, signal = null) {
  const MAX_ITER    = 40;
  const MAX_RETRIES = 5;

  let currentPart    = null;
  let retriesForPart = 0;
  let lastFeedback   = null;
  let triedAnswers   = [];   // answers already submitted and marked wrong for this part
  let noInputStreak  = 0;

  send({ type: 'start' });

  for (let i = 0; i < MAX_ITER; i++) {
    if (shouldStop()) { send({ type: 'done', message: 'Stopped.' }); return; }
    const screenshot = await captureTab(tabId);
    const [{ result: page }] = await chrome.scripting.executeScript({ target: { tabId }, func: scrapePage });

    // Ask Claude what to do right now (pass tried answers so it never repeats)
    const action = await claudeGetNextAction(apiKey, screenshot, page.text, currentPart, triedAnswers, lastFeedback, signal);

    if (action.allComplete) {
      send({ type: 'done', message: 'All parts solved — assignment complete!' });
      return;
    }

    if (action.noActiveInput) {
      noInputStreak++;
      if (noInputStreak >= 5) {
        send({ type: 'done', message: 'No more active questions detected.' });
        return;
      }
      send({ type: 'waiting', message: 'Waiting for next part to unlock...' });
      await sleep(2500);
      continue;
    }
    noInputStreak = 0;

    // New part appeared — reset all per-part state
    if (action.activePart !== currentPart) {
      currentPart    = action.activePart;
      retriesForPart = 0;
      lastFeedback   = null;
      triedAnswers   = [];
      send({ type: 'solving', part: currentPart });
    }

    retriesForPart++;
    if (retriesForPart > MAX_RETRIES) {
      send({ type: 'failed', part: currentPart, message: `Gave up after ${MAX_RETRIES} attempts.` });
      return;
    }

    const answerStr = action.unit
      ? `${action.answer} ${action.unit}`
      : String(action.answer ?? '');

    // Refuse to re-submit an already-tried answer — force another loop iteration
    const normalized = answerStr.trim().toLowerCase();
    if (triedAnswers.map(a => a.toLowerCase()).includes(normalized)) {
      send({ type: 'warn', message: `Claude suggested "${answerStr}" again — it was already wrong. Forcing a new approach...` });
      lastFeedback = `"${answerStr}" was already tried and marked incorrect. You must choose a completely different answer.`;
      retriesForPart--; // don't count this as a real attempt
      continue;
    }

    send({ type: 'attempt', part: currentPart, answer: answerStr, attempt: retriesForPart, explanation: action.explanation });

    // Fill answer in page
    const [{ result: fillResult }] = await chrome.scripting.executeScript({
      target: { tabId }, func: fillCurrentAnswer, args: [action]
    });
    await sleep(600);

    // Never submit if nothing was actually selected — give Claude a corrective nudge instead
    if (!fillResult?.ok) {
      send({ type: 'warn', message: `Could not select "${answerStr}" on the page (${fillResult?.reason || 'unknown'}). Asking Claude to try a different approach...` });
      lastFeedback = `The answer "${answerStr}" could not be found as a selectable option on the page. ` +
        `If the choices are graphs or images labeled A, B, C, D — return ONLY the single letter in the answer field.`;
      retriesForPart--;
      continue;
    }

    // Click submit / check
    const [{ result: sub }] = await chrome.scripting.executeScript({ target: { tabId }, func: clickSubmitButton });
    if (!sub.clicked) {
      send({ type: 'warn', message: `Could not find a submit button for ${currentPart}. Click "Check Answer" manually and I'll continue.` });
      await sleep(6000);
      continue;
    }

    // Wait for the page to show feedback
    await sleep(3000);

    // Check whether it was correct
    const ss2 = await captureTab(tabId);
    const [{ result: p2 }] = await chrome.scripting.executeScript({ target: { tabId }, func: scrapePage });
    const check = await claudeCheckResult(apiKey, ss2, p2.text, currentPart, answerStr, signal);

    if (check.isCorrect) {
      send({ type: 'correct', part: currentPart, answer: answerStr });
      // If Claude sees no more parts, finish immediately — no extra loop needed
      if (check.allComplete) {
        send({ type: 'done', message: 'All parts solved — assignment complete!' });
        return;
      }
      lastAnswer   = null;
      lastFeedback = null;
      await sleep(1500); // Let the page animate / unlock next part
    } else {
      triedAnswers.push(answerStr);   // never suggest this again
      lastFeedback = check.feedback;
      send({ type: 'incorrect', part: currentPart, feedback: check.feedback });
    }
  }

  send({ type: 'done', message: 'Reached maximum iterations.' });
}

// ─── Claude calls ─────────────────────────────────────────────────────────────

async function claudeGetNextAction(apiKey, screenshot, pageText, currentPart, triedAnswers, lastFeedback, signal) {
  let ctx = '';
  if (currentPart) ctx += `\nCurrently solving: ${currentPart}`;
  if (triedAnswers?.length) ctx += `\ntried_answers (all WRONG — do not use any of these): ${triedAnswers.join(', ')}`;
  if (lastFeedback) ctx += `\nPage feedback on last attempt: ${lastFeedback}`;

  const resp = await fetchClaude(apiKey, SOLVE_STEP_SYSTEM, [{
    role: 'user',
    content: [
      imgBlock(screenshot),
      { type: 'text', text: `Identify and solve the current active question.${ctx}\n\nPage text:\n${pageText}` }
    ]
  }], signal);
  return extractJSON(resp.content[0].text) || { noActiveInput: true };
}

async function claudeCheckResult(apiKey, screenshot, pageText, part, answer, signal) {
  const resp = await fetchClaude(apiKey, CHECK_RESULT_SYSTEM, [{
    role: 'user',
    content: [
      imgBlock(screenshot),
      { type: 'text', text: `I submitted "${answer}" for ${part}. Was it correct?\n\nPage text:\n${pageText.slice(0, 3000)}` }
    ]
  }], signal);
  return extractJSON(resp.content[0].text) || { isCorrect: false, feedback: 'Could not read result' };
}

async function doChat({ tabId, message, history }, apiKey) {
  const [{ result: page }] = await chrome.scripting.executeScript({ target: { tabId }, func: scrapePage });
  const screenshot = await captureTab(tabId);
  const messages = [
    ...history.map(h => ({ role: h.role, content: h.content })),
    {
      role: 'user',
      content: [
        imgBlock(screenshot),
        { type: 'text', text: `${message}\n\n(Page: ${page.url})` }
      ]
    }
  ];
  const resp = await fetchClaude(apiKey, CHAT_SYSTEM, messages);
  const text = resp.content[0].text;
  return {
    ok: true, text,
    newHistory: [...history, { role: 'user', content: message }, { role: 'assistant', content: text }]
  };
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function captureTab(tabId) {
  const tab = await chrome.tabs.get(tabId);
  return chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
}

async function fetchClaude(apiKey, system, messages, signal = null) {
  const res = await fetch(CLAUDE_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 2048, system, messages }),
    ...(signal ? { signal } : {})
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error?.message || `API error ${res.status}`);
  }
  return res.json();
}

function imgBlock(dataUrl) {
  return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: dataUrl.split(',')[1] } };
}

function extractJSON(text) {
  try { const m = text.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : null; }
  catch (_) { return null; }
}

// ─── Page-context functions (serialized and injected via executeScript) ────────

function scrapePage() {
  return { url: location.href, text: document.body.innerText.slice(0, 12000) };
}

function fillCurrentAnswer(solution) {
  function setVal(el, v) {
    const d = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    if (d?.set) d.set.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input',  { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Extract a single letter (A-E) from any answer string, e.g. "Graph C", "option B", "C)"
  function extractLetter(str) {
    if (!str) return null;
    const s = str.trim();
    // Exact single letter
    if (/^[a-eA-E]$/.test(s)) return s.toLowerCase();
    // Letter at the start: "A." "A)" "A:"
    const start = s.match(/^([a-eA-E])[.):\s]/);
    if (start) return start[1].toLowerCase();
    // "option C", "graph B", "choice D", "answer A"
    const mid = s.match(/\b(?:option|graph|choice|answer|curve|line|plot)\s+([a-eA-E])\b/i);
    if (mid) return mid[1].toLowerCase();
    // Isolated letter anywhere: "the answer is C"
    const iso = s.match(/\bthe\s+(?:answer\s+is\s+)?([a-eA-E])\b/i);
    if (iso) return iso[1].toLowerCase();
    // Last resort: any standalone letter in the string
    const any = s.match(/\b([a-eA-E])\b/);
    if (any) return any[1].toLowerCase();
    return null;
  }

  // Multiple choice (radio buttons OR image/graph-tile choices)
  if (solution.type === 'multiple_choice') {
    const raw    = (solution.answer || '').trim();
    const target = raw.toLowerCase();
    const letter = extractLetter(raw);
    const letterIdx = letter ? letter.charCodeAt(0) - 97 : -1; // 0=A, 1=B …

    const radios = [...document.querySelectorAll('input[type="radio"]')]
      .filter(r => r.offsetParent !== null && !r.disabled);

    let hit = null;

    // Strategy 1 — label text contains the answer string
    hit = radios.find(r => {
      const lbl = document.querySelector(`label[for="${r.id}"]`) || r.closest('label');
      return lbl && lbl.innerText.toLowerCase().includes(target.slice(0, 40));
    });

    // Strategy 2 — label text IS exactly the letter (e.g. "A", "B")
    if (!hit && letter) {
      hit = radios.find(r => {
        const lbl = document.querySelector(`label[for="${r.id}"]`) || r.closest('label');
        const t   = lbl ? lbl.innerText.trim().toLowerCase() : '';
        return t === letter || t === `(${letter})` || t.startsWith(letter + '.');
      });
    }

    // Strategy 3 — aria-label or data attributes carry the letter
    if (!hit && letter) {
      hit = radios.find(r =>
        (r.getAttribute('aria-label') || '').toLowerCase().startsWith(letter) ||
        (r.value || '').toLowerCase() === letter
      );
    }

    // Strategy 4 — by index order (A=0, B=1, …); for image-choice questions
    if (!hit && letterIdx >= 0 && radios[letterIdx]) {
      hit = radios[letterIdx];
    }

    if (hit) { hit.click(); return { ok: true, method: 'radio', letter }; }

    // Strategy 5 — non-radio clickable choice tiles (image-based MC)
    // Look for buttons / divs that act as answer choices
    const tiles = [
      ...document.querySelectorAll('button, [role="radio"], [role="option"], [class*="choice"], [class*="answer-option"], [class*="answer_option"], [class*="graph-choice"], li[class*="choice"]'),
    ].filter(el => el.offsetParent !== null && !el.disabled && !el.getAttribute('aria-disabled'));

    if (tiles.length && letterIdx >= 0 && tiles[letterIdx]) {
      tiles[letterIdx].click();
      return { ok: true, method: 'tile', letter };
    }

    // Strategy 6 — look for an element whose label/aria/text is exactly the letter
    if (letter) {
      const allClickable = [...document.querySelectorAll('[role="button"], button, div, li')]
        .filter(el => el.offsetParent !== null);
      const byLabel = allClickable.find(el => {
        const t = (el.getAttribute('aria-label') || el.innerText || '').trim().toLowerCase();
        return t === letter || t === `(${letter})`;
      });
      if (byLabel) { byLabel.click(); return { ok: true, method: 'aria-label', letter }; }
    }

    return { ok: false, reason: `no clickable option matched "${raw}" (tried text, letter "${letter}", index ${letterIdx}, tiles)` };
  }

  // Select all that apply (checkboxes)
  if (solution.type === 'select_all') {
    const targets = (solution.answers || [])
      .map(a => a.trim().toLowerCase())
      .filter(Boolean);

    // If Claude gave a comma-separated string instead of array, parse it
    if (!targets.length && solution.answer) {
      solution.answer.split(',').forEach(a => targets.push(a.trim().toLowerCase()));
    }

    const boxes = [...document.querySelectorAll('input[type="checkbox"]')]
      .filter(c => c.offsetParent !== null && !c.disabled);

    if (!boxes.length) return { ok: false, reason: 'no checkboxes found' };

    let checked = 0;
    boxes.forEach(cb => {
      const lbl = document.querySelector(`label[for="${cb.id}"]`) || cb.closest('label');
      const text = (lbl ? lbl.innerText : '').toLowerCase();
      const shouldBeChecked = targets.some(t => t.length > 2 && text.includes(t.slice(0, 50)));
      if (shouldBeChecked && !cb.checked) { cb.click(); checked++; }
      // Uncheck ones that shouldn't be checked (clear any accidental pre-checks)
      if (!shouldBeChecked && cb.checked) cb.click();
    });

    return { ok: true, method: 'checkbox', checked };
  }

  // Numeric / text
  const inputs = [...document.querySelectorAll('input[type="text"], input[type="number"], [contenteditable="true"]')]
    .filter(el => el.offsetParent !== null && !el.disabled && !el.readOnly);

  if (!inputs.length) return { ok: false, reason: 'no active inputs found' };

  const el0 = inputs[0];
  if (el0.isContentEditable) {
    el0.focus();
    el0.innerText = String(solution.answer ?? '');
    el0.dispatchEvent(new Event('input', { bubbles: true }));
  } else {
    setVal(el0, String(solution.answer ?? ''));
  }

  // Unit dropdown near the input
  if (solution.unit) {
    const rect = el0.getBoundingClientRect();
    const nearSel = [...document.querySelectorAll('select')]
      .filter(s => s.offsetParent !== null)
      .find(s => {
        const r = s.getBoundingClientRect();
        return Math.abs(r.top - rect.top) < 80 && Math.abs(r.left - rect.left) < 400;
      });
    if (nearSel) {
      const unitLow = solution.unit.toLowerCase();
      const opt = [...nearSel.options].find(o => o.text.toLowerCase().includes(unitLow));
      if (opt) { nearSel.value = opt.value; nearSel.dispatchEvent(new Event('change', { bubbles: true })); }
    }
  }

  return { ok: true, method: 'text' };
}

function clickSubmitButton() {
  const candidates = [
    ...document.querySelectorAll('button:not([disabled])'),
    ...document.querySelectorAll('input[type="submit"]:not([disabled])'),
    ...document.querySelectorAll('[role="button"]:not([aria-disabled="true"])'),
  ].filter(el => el.offsetParent !== null);

  const kw = /check answer|check answers|check|submit|done/i;
  const btn = candidates.find(el =>
    kw.test(el.textContent?.trim() || '') ||
    kw.test(el.value || '') ||
    kw.test(el.getAttribute('aria-label') || '') ||
    kw.test(el.getAttribute('data-label') || '')
  );

  if (btn) { btn.click(); return { clicked: true, text: btn.textContent?.trim() || btn.value || '' }; }
  return { clicked: false };
}
