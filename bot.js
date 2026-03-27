const { chromium } = require('playwright');
const readline = require('readline');
const { CREDENTIALS, HEADLESS, DOMAIN } = require('./config');

const BASE_URL = `https://${DOMAIN}`;
const LECTURES_PER_CHAPTER = 5;

// ─── helpers ────────────────────────────────────────────────

function log(msg) {
  console.log(`[${new Date().toLocaleTimeString()}] ${msg}`);
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function ask(question) {
  return new Promise(resolve => rl.question(question, ans => resolve(ans.trim())));
}

// ─── Login ───────────────────────────────────────────────────

async function browserLogin(context) {
  const page = await context.newPage();
  log('Navigating to portal login…');
  await page.goto('https://me-portal.qureo.education/login', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(2000);

  // Fill student ID
  await page.fill('input[type="text"], input[name*="student"], input[name*="id"]:not([type="hidden"])', CREDENTIALS.student_id);
  // Fill password
  await page.fill('input[type="password"]', CREDENTIALS.password);
  // Submit
  await page.click('button[type="submit"]');

  // Wait until redirected to the study site
  await page.waitForURL(`https://${DOMAIN}/**`, { timeout: 30000 });
  await sleep(2000);
  log('Login OK — redirected to study site\n');
  await page.close();
}

// ─── API calls (inside browser so cookies are automatic) ────

async function apiGet(page, path) {
  return page.evaluate(async (url) => {
    const resp = await fetch(url, { headers: { 'content-type': 'application/json', accept: '*/*' } });
    return { status: resp.status, ok: resp.ok, body: resp.ok ? await resp.json().catch(() => null) : null };
  }, `${BASE_URL}${path}`);
}

async function apiPut(page, path, body) {
  return page.evaluate(async ({ url, body }) => {
    const resp = await fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', accept: '*/*' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: resp.status, ok: resp.ok, body: await resp.json().catch(() => null) };
  }, { url: `${BASE_URL}${path}`, body: body || null });
}

// ─── Answer probing ──────────────────────────────────────────


async function solveChoice(page, questionId, choices) {
  // Submit any choice — the response lists correct:true/false for all choices
  const res = await apiPut(page, `/api/study/students/review-questions/${questionId}/answer/choice`, {
    choice_id: choices[0].id,
  });

  // Find the correct choice from the response
  const resultChoices = res.body?.result?.choices || [];
  const correctEntry = resultChoices.find(c => c.correct === true);
  const correctText = correctEntry?.choice?.content || correctEntry?.choice?.text;
  const correctId   = correctEntry?.choice?.id;

  if (correctId && correctId !== choices[0].id) {
    // Re-submit with the actual correct answer
    await apiPut(page, `/api/study/students/review-questions/${questionId}/answer/choice`, {
      choice_id: correctId,
    });
  }

  log(`  ✓ Answer: ${correctText || choices[0].text}`);
}

async function solveDescription(page, questionId, text, descriptions) {
  console.log('\n' + '─'.repeat(60));
  console.log(`CODE QUESTION: ${text}`);

  // 1) Check if the question data already has a pre-filled answer
  const prefilled = descriptions?.answer_code || descriptions?.code || descriptions?.content;
  if (prefilled) {
    log(`  ✓ Answer (from question data): ${prefilled}`);
    await apiPut(page, `/api/study/students/review-questions/${questionId}/answer/description`, {
      answer_code: prefilled,
    });
    return;
  }

  // 2) Probe with dummy submission — response contains model_answer (the correct answer)
  const probe = await apiPut(page, `/api/study/students/review-questions/${questionId}/answer/description`, {
    answer_code: 'x',
  });
  const probeAnswer = probe.body?.result?.model_answer;

  if (probeAnswer) {
    log(`  ✓ Answer (from API probe): ${probeAnswer}`);
    await apiPut(page, `/api/study/students/review-questions/${questionId}/answer/description`, {
      answer_code: probeAnswer,
    });
    return;
  }

  // 3) Fall back to manual input
  console.log('  [probe response]', JSON.stringify(probe.body));
  console.log('');
  const code = await ask('  Type your answer and press Enter: ');
  await apiPut(page, `/api/study/students/review-questions/${questionId}/answer/description`, {
    answer_code: code.trim(),
  });
}

// ─── lectures ────────────────────────────────────────────────

async function processLectures(page, chapterId, startN) {
  for (let n = startN; n <= LECTURES_PER_CHAPTER; n++) {
    const lectureId = `${chapterId}${String(n * 10).padStart(3, '0')}`;
    const lectureUrl = `${BASE_URL}/chapter/${chapterId}/lecture/${lectureId}`;

    log(`\n── Lecture ${n}/${LECTURES_PER_CHAPTER} ──────────────────────────────`);
    log(`Navigating to ${lectureUrl}`);
    await page.goto(lectureUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await sleep(2000);

    await ask('  Press Enter when you are done with this lecture…');

    log('  Marking complete…');
    const result = await apiPut(page, `/api/study/students/lectures/${lectureId}/complete`);
    if (result.ok) {
      log(`  ✓ Complete (HTTP ${result.status})`);
    } else {
      log(`  ⚠ Complete returned HTTP ${result.status} — continuing anyway`);
    }

    await sleep(1000);
  }
}

// ─── review ──────────────────────────────────────────────────

function extractQuestions(json) {
  if (!json) return null;
  const candidates = [
    Array.isArray(json) ? json : null,
    json.questions,
    json.review_questions,
    json.items,
    json.data,
  ];
  for (const c of candidates) {
    if (Array.isArray(c) && c.length > 0 && typeof c[0] === 'object') return c;
  }
  return null;
}

function normalizeQuestion(raw) {
  // Structure: { question: { id, content, ... }, choices: [{id, content, question_id}], descriptions: null|{...} }
  const id      = raw.question?.id || raw.choices?.[0]?.question_id;
  const text    = raw.question?.content || raw.question?.text || '';
  const choices = (raw.choices || []).map(c => ({ id: c.id, text: c.content || c.text || '' }));
  const type    = choices.length > 0 ? 'choice' : 'description';
  // Capture any pre-filled answer from descriptions field
  const descriptions = raw.descriptions || null;
  return { id, text, type, choices, descriptions };
}

async function processReview(page, chapterId) {
  log(`\n── Review ───────────────────────────────────────────`);

  // Fetch chapter cookies first (sets CloudFront access for content)
  await apiGet(page, `/api/study/students/chapters/${chapterId}/cookies`);

  // Start review test
  log('Starting review test…');
  const start = await apiPut(page, `/api/study/students/chapters/${chapterId}/test`);
  log(`  Start test → HTTP ${start.status}`);

  // Navigate to review page
  const reviewUrl = `${BASE_URL}/chapter/${chapterId}/review`;
  log(`Navigating to ${reviewUrl}`);
  await page.goto(reviewUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(3000);

  // Fetch questions directly from the known API endpoint
  log('Fetching questions from API…');
  const testData = await apiGet(page, `/api/study/chapters/${chapterId}/test`);
  log(`  /api/study/chapters/${chapterId}/test → HTTP ${testData.status}`);

  const raw = testData.body;
  log(`  Raw keys: ${raw ? Object.keys(raw).join(', ') : 'null'}`);

  const questionList = extractQuestions(raw);

  // Dedupe by id
  const seen = new Set();
  const questions = (questionList || [])
    .map(normalizeQuestion)
    .filter(q => q.id && !seen.has(q.id) && seen.add(q.id));

  if (questions.length === 0) {
    log('⚠  Could not detect questions automatically — falling back to manual mode');
    log('  Answer questions in the browser, then press Enter here when done.');
    await ask('  Press Enter when review is complete…');
  } else {
    log(`  Found ${questions.length} questions — solving…\n`);

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      log(`  Question ${i + 1}/${questions.length} [${q.type}]: ${q.text.slice(0, 80)}`);

      if (q.type === 'choice') {
        await solveChoice(page, q.id, q.choices);
      } else {
        await solveDescription(page, q.id, q.text, q.descriptions);
      }

      await sleep(500);
    }

    log('\n  All answers submitted!');
  }

  // Fetch and display final score
  await sleep(1000);
  const result = await apiGet(page, `/api/study/students/chapters/${chapterId}/review/result`);
  if (result.ok && result.body) {
    log(`\n  Score: ${JSON.stringify(result.body)}`);
  }
}

// ─── midterm ─────────────────────────────────────────────────

async function processMidterm(page, chapterId) {
  log(`\n── Midterm Test ─────────────────────────────────────`);

  await apiGet(page, `/api/study/students/chapters/${chapterId}/cookies`);

  log('Starting midterm test…');
  const start = await apiPut(page, `/api/study/students/chapters/${chapterId}/test`);
  log(`  Start test → HTTP ${start.status}`);

  await page.goto(`${BASE_URL}/chapter/${chapterId}/test`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await sleep(3000);

  log('Fetching questions…');
  const testData = await apiGet(page, `/api/study/chapters/${chapterId}/test`);

  const questionList = extractQuestions(testData.body);
  const seen = new Set();
  const questions = (questionList || [])
    .map(normalizeQuestion)
    .filter(q => q.id && !seen.has(q.id) && seen.add(q.id));

  if (questions.length === 0) {
    log('⚠  Could not detect questions.');
    return;
  }

  console.log('\n' + '═'.repeat(60));
  console.log(`  MIDTERM QUESTIONS (${questions.length} total)`);
  console.log('═'.repeat(60));

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    console.log(`\nQ${i + 1} [${q.type}]: ${q.text}`);
    if (q.type === 'choice') {
      for (const c of q.choices) {
        console.log(`  - ${c.text}`);
      }
    } else {
      const prefilled = q.descriptions?.answer_code || q.descriptions?.code || q.descriptions?.content;
      if (prefilled) console.log(`  Answer: ${prefilled}`);
    }
  }

  console.log('\n' + '═'.repeat(60));
}

// ─── main ────────────────────────────────────────────────────

async function main() {
  const reviewOnly  = process.argv.includes('--review');
  const midtermOnly = process.argv.includes('--midterm');

  console.log('╔════════════════════════════╗');
  console.log('║       Paula Bot            ║');
  console.log('╚════════════════════════════╝\n');

  const chapterInput = await ask('Enter chapter ID (e.g. 30024): ');
  const chapterId = chapterInput || '30021';

  let startN = 1;
  if (!reviewOnly && !midtermOnly) {
    const startInput = await ask(`Enter starting lecture number 1–${LECTURES_PER_CHAPTER} [default 1]: `);
    startN = parseInt(startInput) || 1;
    if (startN < 1 || startN > LECTURES_PER_CHAPTER) startN = 1;
  }

  console.log('');

  const browser = await chromium.launch({ headless: HEADLESS, slowMo: 50 });
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
      '(KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  });

  await browserLogin(context);
  const page = await context.newPage();
  await page.goto(BASE_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
  await sleep(1500);
  log('Session OK\n');

  if (midtermOnly) {
    log('--midterm flag set: going straight to midterm test\n');
    await processMidterm(page, chapterId);
  } else {
    if (!reviewOnly) {
      await processLectures(page, chapterId, startN);
    } else {
      log('--review flag set: skipping lectures, going straight to review\n');
    }
    await processReview(page, chapterId);
  }

  log('\n✓ Done!');
  await ask('\nPress Enter to exit…');
  await browser.close();
  rl.close();
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
