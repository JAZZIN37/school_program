'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const port = 18000 + (process.pid % 1000);
const baseUrl = `http://127.0.0.1:${port}`;
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-only-test-'));
const fixturePath = path.join(fixtureDir, 'sample.pdf');
let logs = '';

const fixtureResult = spawnSync('python3', [
  '-c',
  'import fitz,sys; d=fitz.open(); p=d.new_page(width=595,height=841); p.insert_text((72,100), "School translation test", fontsize=16); d.save(sys.argv[1]); d.close()',
  fixturePath,
], { encoding: 'utf8' });
if (fixtureResult.status !== 0) {
  throw new Error(`PDF 테스트 파일 생성 실패: ${fixtureResult.stderr || fixtureResult.stdout}`);
}
const pdfFixture = fs.readFileSync(fixturePath);

const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    HERMES_MOCK_TRANSLATION: 'Перевод',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

server.stdout.on('data', chunk => { logs += chunk.toString(); });
server.stderr.on('data', chunk => { logs += chunk.toString(); });

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForHealth() {
  for (let i = 0; i < 80; i++) {
    if (server.exitCode !== null) throw new Error(`테스트 서버가 조기 종료됨 (exit ${server.exitCode})\n${logs}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      const json = await response.json();
      if (response.ok && json.ok) return;
    } catch (_) {}
    await delay(100);
  }
  throw new Error(`테스트 서버 준비 시간 초과\n${logs}`);
}

function makePdfForm(filename = '한글 샘플.pdf') {
  const form = new FormData();
  form.append('targetLanguage', 'Russian');
  form.append('sourceLanguage', 'Korean');
  form.append('document', new Blob([pdfFixture], { type: 'application/pdf' }), filename);
  return form;
}

async function run() {
  await waitForHealth();

  const noFileResponse = await fetch(`${baseUrl}/api/translate`, { method: 'POST', body: new FormData() });
  assert.equal(noFileResponse.status, 400);

  const textForm = new FormData();
  textForm.append('targetLanguage', 'Russian');
  textForm.append('document', new Blob(['PDF가 아닙니다.'], { type: 'text/plain' }), '거부대상.txt');
  const textResponse = await fetch(`${baseUrl}/api/translate`, { method: 'POST', body: textForm });
  const textJson = await textResponse.json();
  assert.equal(textResponse.status, 400);
  assert.equal(textJson.ok, false);
  assert.match(textJson.error, /PDF/);

  const response = await fetch(`${baseUrl}/api/translate`, { method: 'POST', body: makePdfForm() });
  const json = await response.json();
  assert.equal(response.status, 200, json.error || 'PDF 번역 요청 실패');
  assert.equal(json.ok, true);
  assert.equal(json.filename, '한글 샘플.pdf');
  assert.equal(json.translatedPdfFilename, '한글 샘플_Russian_번역본.pdf');
  assert.equal('translatedHwpxBase64' in json, false);
  assert.equal('translatedHwpxFilename' in json, false);
  assert.equal('previewHtml' in json, false);
  assert.match(json.translatedText, /Перевод/);
  const pdf = Buffer.from(json.translatedPdfBase64, 'base64');
  assert.equal(pdf.subarray(0, 4).toString('ascii'), '%PDF');

  const jobStart = await fetch(`${baseUrl}/api/jobs`, { method: 'POST', body: makePdfForm('진행률 테스트.pdf') });
  const jobStartJson = await jobStart.json();
  assert.equal(jobStart.status, 202, jobStartJson.error || '비동기 PDF 번역 작업 시작 실패');
  assert.equal(jobStartJson.ok, true);
  assert.match(jobStartJson.jobId, /^[a-f0-9-]{20,}$/i);

  let job = null;
  for (let i = 0; i < 400; i++) {
    const jobResponse = await fetch(`${baseUrl}/api/jobs/${jobStartJson.jobId}`);
    job = await jobResponse.json();
    assert.equal(jobResponse.status, 200, job.error || '작업 상태 조회 실패');
    assert.ok(Number.isFinite(job.progress));
    assert.ok(job.progress >= 0 && job.progress <= 100);
    if (job.status === 'completed') break;
    if (job.status === 'failed') throw new Error(job.error || '비동기 PDF 번역 실패');
    await delay(50);
  }
  assert.equal(job.status, 'completed');
  assert.equal(job.progress, 100);
  assert.match(job.result.translatedText, /Перевод/);
  assert.equal('translatedHwpxFilename' in job.result, false);

  const editedText = '수정된 PDF 번역 첫째 문장\n수정된 PDF 번역 둘째 문장';
  const saveResponse = await fetch(`${baseUrl}/api/jobs/${jobStartJson.jobId}/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ translatedText: editedText }),
  });
  const saved = await saveResponse.json();
  assert.equal(saveResponse.status, 200, saved.error || '수정 번역 저장 실패');
  assert.equal(saved.result.translatedText, editedText);
  assert.equal(saved.result.edited, true);
  assert.equal('translatedHwpxFilename' in saved.result, false);

  const savedPdfResponse = await fetch(`${baseUrl}/api/jobs/${jobStartJson.jobId}/download/pdf`);
  assert.equal(savedPdfResponse.status, 200);
  const savedPdf = Buffer.from(await savedPdfResponse.arrayBuffer());
  assert.equal(savedPdf.subarray(0, 4).toString('ascii'), '%PDF');
  assert.match(savedPdfResponse.headers.get('content-type') || '', /application\/pdf/);

  for (const format of ['txt', 'hwpx']) {
    const unsupported = await fetch(`${baseUrl}/api/jobs/${jobStartJson.jobId}/download/${format}`);
    assert.equal(unsupported.status, 404);
  }

  const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  const serverSource = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
  assert.doesNotMatch(serverSource, /spawnSync\(['"]python3['"]/);
  assert.doesNotMatch(serverSource, /미리보기는 원본 구조/);
  assert.match(html, /accept="\.pdf"/);
  assert.match(html, /PDF 파일만/);
  assert.match(html, /id="downloadPdf"/);
  assert.doesNotMatch(html, /id="downloadTxt"|id="downloadHwpx"/);
  assert.doesNotMatch(html, /HWPX|DOCX|TXT|\.hwpx|\.docx|\.txt/);
  assert.doesNotMatch(html, /previewFrame|preview-card|번역 미리보기/);
  assert.doesNotMatch(html, /id="translatedText"[^>]*readonly/);
  assert.match(html, /id="saveTranslation"/);
  assert.match(html, /id="progressBar"/);
  assert.match(html, /id="downloadStatus"/);

  console.log(JSON.stringify({ ok: true, filename: json.filename, pdfBytes: pdf.length, editedPdfBytes: savedPdf.length }, null, 2));
}

const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('전체 회귀 테스트가 120초를 초과함')), 120000));

Promise.race([run(), timeout])
  .catch(err => {
    console.error(err.stack || String(err));
    if (logs) console.error('\n--- server log ---\n' + logs.slice(-6000));
    process.exitCode = 1;
  })
  .finally(() => {
    if (server.exitCode === null) server.kill('SIGTERM');
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });
