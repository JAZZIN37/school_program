const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const mammoth = require('mammoth');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 40 * 1024 * 1024 }
});

const PORT = process.env.PORT || 8090;
// Hermes CLI는 에이전트 초기화 + 모델 응답 시간이 필요하므로 문서 번역은 넉넉하게 잡습니다.
// 환경변수로 조정 가능: HERMES_TIMEOUT_MS=900000 MAX_BATCH_CHARS=1800 MAX_BATCH_ITEMS=8 npm start
const HERMES_TIMEOUT_MS = Number(process.env.HERMES_TIMEOUT_MS || 900000); // 15분
const MAX_BATCH_CHARS = Number(process.env.MAX_BATCH_CHARS || 1800);
const MAX_BATCH_ITEMS = Number(process.env.MAX_BATCH_ITEMS || 8);
const HERMES_TRANSLATOR_PROVIDER = process.env.HERMES_TRANSLATOR_PROVIDER || 'openai-codex';
const HERMES_TRANSLATOR_MODEL = process.env.HERMES_TRANSLATOR_MODEL || 'gpt-5.5';
const JOB_TTL_MS = Number(process.env.JOB_TTL_MS || 2 * 60 * 60 * 1000);
const PIPELINE_TIMEOUT_MS = Number(process.env.PIPELINE_TIMEOUT_MS || 5 * 60 * 1000);
const PIPELINE_MAX_BUFFER = 25 * 1024 * 1024;
const LOG_PATH = path.join(__dirname, 'translation.log');
const jobs = new Map();

function normalizeUploadFilename(filename) {
  const original = String(filename || 'document');
  if (!/[\u0080-\u00ff]/.test(original)) return original;

  try {
    const decoded = Buffer.from(original, 'latin1').toString('utf8');
    if (!decoded || decoded.includes('\uFFFD')) return original;

    const originalControlCount = (original.match(/[\u0080-\u009f]/g) || []).length;
    const decodedControlCount = (decoded.match(/[\u0080-\u009f]/g) || []).length;
    const decodedHasTargetScript = /[가-힣\u3040-\u30ff\u3400-\u9fff\u0400-\u04ff]/.test(decoded);
    return originalControlCount > decodedControlCount || decodedHasTargetScript ? decoded : original;
  } catch (_) {
    return original;
  }
}

function isPdfUpload(file, filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const signature = file?.buffer?.subarray(0, 4).toString('ascii') || '';
  return ext === '.pdf' && signature === '%PDF';
}

function log(message, level = 'log') {
  const line = `[${new Date().toISOString()}] ${message}`;
  if (level === 'error') console.error(line);
  else console.log(line);
  try {
    fs.appendFileSync(LOG_PATH, line + '\n', 'utf8');
  } catch (_) {}
}

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '2mb' }));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, engine: `Hermes Agent CLI (${HERMES_TRANSLATOR_PROVIDER}/${HERMES_TRANSLATOR_MODEL}, safe toolset)` });
});

app.post('/api/jobs', upload.single('document'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ ok: false, error: '문서 파일을 선택해 주세요.' });
  }
  const targetLanguage = String(req.body.targetLanguage || 'Russian').trim();
  const customLanguage = String(req.body.customLanguage || '').trim();
  const finalTarget = targetLanguage === 'custom' ? customLanguage : targetLanguage;
  if (!finalTarget) {
    return res.status(400).json({ ok: false, error: '번역할 언어를 입력해 주세요.' });
  }
  const sourceLanguage = String(req.body.sourceLanguage || 'Korean').trim() || 'Korean';
  const filename = normalizeUploadFilename(req.file.originalname || 'document');
  if (!isPdfUpload(req.file, filename)) {
    return res.status(400).json({ ok: false, error: 'PDF 파일만 업로드할 수 있습니다.' });
  }
  const id = randomUUID();
  const job = {
    id,
    status: 'queued',
    progress: 0,
    stage: '번역 작업을 준비하고 있습니다.',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    error: null,
    result: null,
    artifacts: {},
  };
  jobs.set(id, job);
  const input = {
    buffer: Buffer.from(req.file.buffer),
    size: req.file.size,
    filename,
    ext: path.extname(filename).toLowerCase(),
    targetLanguage: finalTarget,
    sourceLanguage,
  };
  setImmediate(() => {
    processTranslationJob(job, input).catch(err => failJob(job, err));
  });
  return res.status(202).json({ ok: true, jobId: id, status: job.status, progress: job.progress, stage: job.stage });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '번역 작업을 찾지 못했습니다. 다시 번역을 시작해 주세요.' });
  return res.json(publicJob(job));
});

app.post('/api/jobs/:id/save', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ ok: false, error: '번역 작업을 찾지 못했습니다. 다시 번역을 시작해 주세요.' });
  if (job.status !== 'completed' || !job.result) {
    return res.status(409).json({ ok: false, error: '번역 완료 후에 수정 내용을 저장할 수 있습니다.' });
  }
  const translatedText = String(req.body?.translatedText || '').replace(/\r\n/g, '\n').trim();
  if (!translatedText) return res.status(400).json({ ok: false, error: '저장할 번역 내용을 입력해 주세요.' });
  try {
    updateJob(job, 92, '수정한 번역 내용으로 PDF를 다시 만들고 있습니다.', 'saving');
    const editedBlocks = plainTextToEditableBlocks(translatedText);
    const title = `${path.basename(job.result.filename, path.extname(job.result.filename))} · ${job.result.targetLanguage} 수정 번역본`;
    const html = buildPreviewHtml({ title, blocks: editedBlocks });
    const pdfBase64 = await buildPdfBase64(html, editedBlocks, '', 'text');
    job.artifacts = {
      pdf: Buffer.from(pdfBase64, 'base64'),
    };
    job.result = {
      ...job.result,
      translatedText,
      edited: true,
      translatedPdfFilename: buildOutputName(job.result.filename, `${job.result.targetLanguage}_수정`, '.pdf'),
    };
    updateJob(job, 100, '수정 내용이 저장되었습니다. PDF 다운로드 파일도 수정본으로 갱신되었습니다.', 'completed');
    return res.json({ ok: true, result: job.result, progress: job.progress, stage: job.stage });
  } catch (err) {
    failJob(job, err);
    return res.status(500).json({ ok: false, error: err.message || String(err) });
  }
});

app.get('/api/jobs/:id/download/:format', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'completed' || !job.result) {
    return res.status(404).json({ ok: false, error: '다운로드할 완료 파일을 찾지 못했습니다.' });
  }
  const format = String(req.params.format || '').toLowerCase();
  if (format !== 'pdf') return res.status(404).json({ ok: false, error: 'PDF 다운로드만 지원합니다.' });
  const artifact = job.artifacts?.[format];
  if (!artifact) return res.status(404).json({ ok: false, error: '요청한 형식의 파일이 없습니다.' });
  const info = { type: 'application/pdf', filename: job.result.translatedPdfFilename };
  const asciiName = info.filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
  res.setHeader('Content-Type', info.type);
  res.setHeader('Content-Length', artifact.length);
  res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(info.filename)}`);
  return res.send(artifact);
});

function publicJob(job) {
  return {
    ok: true,
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    stage: job.stage,
    error: job.error,
    result: job.status === 'completed' ? job.result : null,
  };
}

function updateJob(job, progress, stage, status = job.status) {
  job.progress = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
  job.stage = String(stage || '');
  job.status = status;
  job.updatedAt = Date.now();
}

function failJob(job, err) {
  job.status = 'failed';
  job.error = err?.message || String(err);
  job.stage = '번역 작업이 중단되었습니다.';
  job.updatedAt = Date.now();
  log(`비동기 번역 실패 [${job.id}]: ${job.error}`, 'error');
}

function plainTextToEditableBlocks(text) {
  return String(text || '').replace(/\r\n/g, '\n').split('\n').map(line => (
    line.trim() ? { type: 'paragraph', text: line, source: 'edited-text' } : { type: 'blank', text: '' }
  ));
}

async function processTranslationJob(job, input) {
  const startedAt = Date.now();
  let cleanupDir = null;
  try {
    updateJob(job, 3, '문서를 업로드하고 내용을 추출하고 있습니다.', 'running');
    log(`비동기 번역 시작 [${job.id}] 파일: ${input.filename}, 크기: ${input.size} bytes, 대상 언어: ${input.targetLanguage}`);
    const extracted = await extractDocument(input.buffer, input.ext, input.filename);
    cleanupDir = extracted.tempDir || null;
    if (!hasTranslatableContent(extracted.blocks)) throw new Error('문서에서 번역할 텍스트를 찾지 못했습니다.');
    const total = Math.max(1, collectTranslatableItems(extracted.blocks).items.length);
    updateJob(job, 10, `문서 추출 완료 · 번역할 항목 ${total}개`, 'running');
    const translatedBlocks = await translateBlocks(
      extracted.blocks,
      input.targetLanguage,
      input.sourceLanguage,
      ({ completed, total: itemTotal }) => {
        const progress = 10 + Math.round((completed / Math.max(1, itemTotal)) * 65);
        updateJob(job, progress, `번역 진행 중 · ${completed}/${itemTotal} 항목`, 'running');
      },
    );
    const translatedText = blocksToPlainText(translatedBlocks);
    const title = `${path.basename(input.filename, input.ext)} · ${input.targetLanguage} 번역본`;
    const html = buildPreviewHtml({ title, blocks: translatedBlocks });
    updateJob(job, 80, '번역 완료 · PDF 파일을 만들고 있습니다.', 'running');
    const pdfBase64 = await buildPdfBase64(html, translatedBlocks, extracted.sourcePath, extracted.kind);
    job.artifacts = {
      pdf: Buffer.from(pdfBase64, 'base64'),
    };
    job.result = {
      filename: input.filename,
      targetLanguage: input.targetLanguage,
      sourceLanguage: input.sourceLanguage,
      kind: extracted.kind,
      paragraphCount: countTranslatableBlocks(extracted.blocks),
      sourceText: extracted.sourceText,
      translatedText,
      translatedPdfFilename: buildOutputName(input.filename, input.targetLanguage, '.pdf'),
      edited: false,
      engine: 'Hermes Agent CLI',
    };
    updateJob(job, 100, `번역과 파일 생성이 완료되었습니다. (${Math.round((Date.now() - startedAt) / 1000)}초)`, 'completed');
    log(`비동기 번역 완료 [${job.id}]: ${Math.round((Date.now() - startedAt) / 1000)}초`);
  } finally {
    if (cleanupDir) {
      try { fs.rmSync(cleanupDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

setInterval(() => {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs.entries()) {
    if (job.updatedAt < cutoff) jobs.delete(id);
  }
}, Math.min(JOB_TTL_MS, 10 * 60 * 1000)).unref();

app.post('/api/translate', upload.single('document'), async (req, res) => {
  const startedAt = Date.now();
  let cleanupDir = null;
  try {
    log('POST /api/translate 요청 도착');
    if (!req.file) {
      return res.status(400).json({ ok: false, error: '문서 파일을 선택해 주세요.' });
    }

    const targetLanguage = String(req.body.targetLanguage || 'Russian').trim();
    const customLanguage = String(req.body.customLanguage || '').trim();
    const finalTarget = targetLanguage === 'custom' ? customLanguage : targetLanguage;
    if (!finalTarget) {
      return res.status(400).json({ ok: false, error: '번역할 언어를 입력해 주세요.' });
    }

    const sourceLanguage = String(req.body.sourceLanguage || 'Korean').trim() || 'Korean';
    const filename = normalizeUploadFilename(req.file.originalname || 'document');
    const ext = path.extname(filename).toLowerCase();
    if (!isPdfUpload(req.file, filename)) {
      return res.status(400).json({ ok: false, error: 'PDF 파일만 업로드할 수 있습니다.' });
    }
    log(`파일: ${filename}, 크기: ${req.file.size} bytes, 대상 언어: ${finalTarget}`);

    const extracted = await extractDocument(req.file.buffer, ext, filename);
    cleanupDir = extracted.tempDir || null;
    if (!hasTranslatableContent(extracted.blocks)) {
      return res.status(400).json({ ok: false, error: '문서에서 번역할 텍스트를 찾지 못했습니다.' });
    }

    const translatedBlocks = await translateBlocks(extracted.blocks, finalTarget, sourceLanguage);
    const translatedText = blocksToPlainText(translatedBlocks);
    const renderHtml = buildPreviewHtml({
      title: `${path.basename(filename, ext)} · ${finalTarget} 번역본`,
      blocks: translatedBlocks,
    });

    const translatedPdfBase64 = await buildPdfBase64(
      renderHtml,
      translatedBlocks,
      extracted.sourcePath,
      extracted.kind,
    );
    const translatedPdfFilename = buildOutputName(filename, finalTarget, '.pdf');

    log(`번역 완료: ${Math.round((Date.now() - startedAt) / 1000)}초`);

    res.json({
      ok: true,
      filename,
      targetLanguage: finalTarget,
      sourceLanguage,
      kind: extracted.kind,
      paragraphCount: countTranslatableBlocks(extracted.blocks),
      sourceText: extracted.sourceText,
      translatedText,
      translatedPdfBase64,
      translatedPdfFilename,
      engine: 'Hermes Agent CLI'
    });
  } catch (err) {
    log(`번역 실패: ${err.message || String(err)}`, 'error');
    res.status(500).json({ ok: false, error: err.message || String(err) });
  } finally {
    if (cleanupDir) {
      try { fs.rmSync(cleanupDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
});

async function extractDocument(buffer, ext, filename) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-trans-'));
  const inputName = `input${ext || ''}`;
  const inputPath = path.join(tmpDir, inputName);
  fs.writeFileSync(inputPath, buffer);

  const result = await runPipelineHelper(['extract', inputPath]);
  if (!result.ok) {
    throw new Error(result.error || '문서 추출 실패');
  }
  const blocks = Array.isArray(result.blocks) ? result.blocks : [];
  return {
    kind: result.kind || inferKindFromExt(ext),
    filename,
    blocks,
    sourceText: result.sourceText || blocksToPlainText(blocks),
    tempDir: tmpDir,
    sourcePath: inputPath,
  };
}

function runPipelineHelper(args) {
  const script = path.join(__dirname, 'tools', 'document_pipeline.py');
  return new Promise((resolve, reject) => {
    const child = spawn('python3', [script, ...args], {
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      fail(new Error(`파이프라인 도우미 실행 시간이 ${Math.round(PIPELINE_TIMEOUT_MS / 1000)}초를 넘었습니다.`));
    }, PIPELINE_TIMEOUT_MS);
    const append = (current, chunk) => {
      const next = current + chunk.toString('utf8');
      if (Buffer.byteLength(next, 'utf8') > PIPELINE_MAX_BUFFER) {
        child.kill('SIGKILL');
        fail(new Error('파이프라인 도우미 출력이 허용 크기를 초과했습니다.'));
        return current;
      }
      return next;
    };
    child.stdout.on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr.on('data', chunk => { stderr = append(stderr, chunk); });
    child.on('error', err => fail(new Error(`파이프라인 도우미 실행 실패: ${err.message}`)));
    child.on('close', code => {
      if (settled) return;
      clearTimeout(timer);
      if (code !== 0) {
        return fail(new Error(stderr.trim() || stdout.trim() || `파이프라인 도우미가 종료 코드 ${code}로 실패했습니다.`));
      }
      const text = stdout.trim();
      try {
        const parsed = JSON.parse(text);
        settled = true;
        resolve(parsed);
      } catch (_) {
        fail(new Error(`파이프라인 도우미 JSON 해석 실패: ${text.slice(0, 400)}`));
      }
    });
  });
}

function inferKindFromExt(ext) {
  if (ext === '.pdf') return 'pdf';
  if (ext === '.hwpx') return 'hwpx';
  if (ext === '.hwp') return 'hwp';
  if (ext === '.docx') return 'docx';
  return 'text';
}

function countTranslatableBlocks(blocks) {
  let count = 0;
  for (const block of blocks || []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'paragraph') {
      if (String(block.text || '').trim()) count++;
      continue;
    }
    if (block.type === 'table') {
      const rows = Array.isArray(block.rows) ? block.rows : [];
      for (const row of rows) {
        for (const cell of (Array.isArray(row) ? row : [])) {
          if (String(cell || '').trim()) count++;
        }
      }
    }
  }
  return count;
}

function hasTranslatableContent(blocks) {
  return countTranslatableBlocks(blocks) > 0;
}

function collectTranslatableItems(blocks) {
  const items = [];
  const refs = [];
  for (let b = 0; b < (blocks || []).length; b++) {
    const block = blocks[b];
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'paragraph') {
      const text = String(block.text || '');
      if (!text.trim()) continue;
      items.push(text);
      refs.push({ type: 'paragraph', blockIndex: b });
      continue;
    }
    if (block.type === 'table') {
      const rows = Array.isArray(block.rows) ? block.rows : [];
      for (let r = 0; r < rows.length; r++) {
        const row = Array.isArray(rows[r]) ? rows[r] : [];
        for (let c = 0; c < row.length; c++) {
          const text = String(row[c] || '');
          if (!text.trim()) continue;
          items.push(text);
          refs.push({ type: 'table', blockIndex: b, rowIndex: r, colIndex: c });
        }
      }
    }
  }
  return { items, refs };
}

function applyTranslatedItemsToBlocks(blocks, refs, translatedItems) {
  const out = JSON.parse(JSON.stringify(blocks || []));
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    const value = String(translatedItems[i] || '');
    if (ref.type === 'paragraph') {
      if (out[ref.blockIndex] && out[ref.blockIndex].type === 'paragraph') {
        out[ref.blockIndex].text = value;
      }
      continue;
    }
    if (ref.type === 'table') {
      const block = out[ref.blockIndex];
      if (!block || block.type !== 'table') continue;
      if (!Array.isArray(block.rows)) block.rows = [];
      if (!Array.isArray(block.rows[ref.rowIndex])) block.rows[ref.rowIndex] = [];
      block.rows[ref.rowIndex][ref.colIndex] = value;
    }
  }
  return out;
}

async function translateBlocks(blocks, targetLanguage, sourceLanguage, onProgress = null) {
  const { items, refs } = collectTranslatableItems(blocks);
  if (!items.length) return JSON.parse(JSON.stringify(blocks || []));
  const translatedItems = await translateTexts(items, targetLanguage, sourceLanguage, onProgress);
  if (!Array.isArray(translatedItems) || translatedItems.length !== items.length) {
    throw new Error('번역 엔진 응답을 구조에 맞게 맞추지 못했습니다.');
  }
  return applyTranslatedItemsToBlocks(blocks, refs, translatedItems);
}

function blocksToPlainText(blocks) {
  const lines = [];
  for (const block of blocks || []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'paragraph') {
      lines.push(String(block.text || '').trimEnd());
      continue;
    }
    if (block.type === 'table') {
      const rows = Array.isArray(block.rows) ? block.rows : [];
      for (const row of rows) {
        const cells = Array.isArray(row) ? row : [];
        lines.push(cells.map(cell => String(cell || '').trim()).join(' | '));
      }
      lines.push('');
      continue;
    }
    if (block.type === 'page_break') {
      lines.push('');
      lines.push('--- PAGE BREAK ---');
      lines.push('');
    }
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function buildPreviewHtml({ title, blocks }) {
  const safeTitle = escapeHtml(title || '번역 결과');
  const items = [];
  for (const block of blocks || []) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'paragraph') {
      const text = String(block.text || '');
      if (!text.trim()) {
        items.push('<div class="preview-blank"></div>');
      } else {
        items.push(`<p class="preview-p">${escapeHtml(text).replace(/\n/g, '<br>')}</p>`);
      }
      continue;
    }
    if (block.type === 'table') {
      const rows = Array.isArray(block.rows) ? block.rows : [];
      if (rows.length) {
        const tableRows = rows.map((row, idx) => {
          const cells = (Array.isArray(row) ? row : []).map(cell => `<td>${escapeHtml(String(cell || '')).replace(/\n/g, '<br>')}</td>`).join('');
          return `<tr>${cells}</tr>`;
        }).join('\n');
        items.push(`<table class="preview-table">${tableRows}</table>`);
      }
      continue;
    }
    if (block.type === 'page_break') {
      items.push('<div class="preview-page-break"></div>');
    }
  }
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  body { margin: 0; background: #f8fafc; color: #111827; font-family: "Malgun Gothic", "Apple SD Gothic Neo", sans-serif; }
  .page { max-width: 900px; margin: 0 auto; padding: 24px; background: #fff; min-height: 100vh; box-sizing: border-box; }
  h1 { margin: 0 0 20px; font-size: 22px; line-height: 1.35; }
  .meta { margin: 0 0 18px; color: #6b7280; font-size: 13px; }
  .preview-p { margin: 0 0 12px; font-size: 15.5px; line-height: 1.7; white-space: pre-wrap; word-break: keep-all; }
  .preview-table { width: 100%; border-collapse: collapse; margin: 12px 0 18px; font-size: 14px; }
  .preview-table td { border: 1px solid #cbd5e1; padding: 8px 10px; vertical-align: top; word-break: keep-all; }
  .preview-blank { height: 12px; }
  .preview-page-break { page-break-after: always; height: 1px; }
</style>
</head>
<body>
  <div class="page">
    <h1>${safeTitle}</h1>
    ${items.join('\n')}
  </div>
</body>
</html>`;
}

async function buildPdfBase64(previewHtml, translatedBlocks, sourcePath, sourceKind) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-pdf-'));
  const htmlPath = path.join(tmpDir, 'preview.html');
  const jsonPath = path.join(tmpDir, 'blocks.json');
  const pdfPath = path.join(tmpDir, 'preview.pdf');
  fs.writeFileSync(htmlPath, previewHtml, 'utf8');
  fs.writeFileSync(jsonPath, JSON.stringify({ blocks: translatedBlocks }, null, 2), 'utf8');
  try {
    const args = sourceKind === 'pdf'
      ? ['overlay-pdf', '--source', sourcePath, '--json', jsonPath, '--output', pdfPath]
      : ['render-pdf', '--html', htmlPath, '--output', pdfPath];
    const result = await runPipelineHelper(args);
    if (!result.ok) {
      throw new Error(result.error || 'PDF 생성 실패');
    }
    return fs.readFileSync(pdfPath).toString('base64');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function buildEmbeddedPdfPreviewHtml(title, pdfBase64) {
  const safeTitle = escapeHtml(title || '번역 결과');
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  html,body{margin:0;width:100%;height:100%;background:#475569;overflow:hidden;}
  embed{display:block;width:100%;height:100%;border:0;background:#fff;}
</style>
</head>
<body><embed type="application/pdf" src="data:application/pdf;base64,${pdfBase64}"></body>
</html>`;
}

async function buildHwpxBase64(translatedBlocks, sourcePath, sourceKind, targetLanguage, translatedPdfBase64) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-hwpx-'));
  const jsonPath = path.join(tmpDir, 'blocks.json');
  const pdfPath = path.join(tmpDir, 'translated.pdf');
  const outPath = path.join(tmpDir, 'translated.hwpx');
  const baseTemplate = path.join(__dirname, 'templates', 'safe_base_template.hwpx');
  const templatePath = sourceKind === 'hwpx' ? sourcePath : baseTemplate;
  fs.writeFileSync(jsonPath, JSON.stringify({ blocks: translatedBlocks }, null, 2), 'utf8');
  try {
    let args;
    if (sourceKind === 'hwpx') {
      args = ['build-hwpx', '--json', jsonPath, '--template', templatePath, '--output', outPath];
    } else {
      args = ['build-hwpx', '--json', jsonPath, '--template', baseTemplate, '--output', outPath];
    }
    const result = await runPipelineHelper(args);
    if (!result.ok) {
      throw new Error(result.error || 'HWPX 생성 실패');
    }
    return fs.readFileSync(outPath).toString('base64');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function extractPlainText(buffer) {
  const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const paragraphs = text.split(/\r?\n/);
  return { kind: 'text', paragraphs, sourceText: paragraphs.join('\n') };
}

async function extractDocx(buffer) {
  const result = await mammoth.extractRawText({ buffer });
  const paragraphs = result.value.split(/\r?\n/).map(s => s.trimEnd());
  return { kind: 'docx', paragraphs, sourceText: paragraphs.join('\n') };
}

function extractHwpx(buffer) {
  const zip = new AdmZip(buffer);
  const sectionEntries = zip.getEntries()
    .filter(e => !e.isDirectory && /^Contents\/section\d+\.xml$/i.test(e.entryName))
    .sort((a, b) => a.entryName.localeCompare(b.entryName, undefined, { numeric: true }));

  if (!sectionEntries.length) {
    throw new Error('HWPX 내부에서 Contents/section*.xml 파일을 찾지 못했습니다. 정상 HWPX 파일인지 확인해 주세요.');
  }

  const sections = [];
  const paragraphs = [];

  for (const entry of sectionEntries) {
    const xml = entry.getData().toString('utf8');
    const sectionParagraphs = [];
    const paragraphRegex = /<hp:p\b[\s\S]*?<\/hp:p>/g;
    let match;
    while ((match = paragraphRegex.exec(xml)) !== null) {
      const pXml = match[0];
      const text = extractTextFromHwpxParagraph(pXml).trimEnd();
      sectionParagraphs.push({ text });
      paragraphs.push(text);
    }
    sections.push({ entryName: entry.entryName, xml, paragraphs: sectionParagraphs });
  }

  return {
    kind: 'hwpx',
    paragraphs,
    sourceText: paragraphs.join('\n'),
    hwpx: { zip, sections }
  };
}

function extractTextFromHwpxParagraph(pXml) {
  let normalized = pXml
    .replace(/<hp:lineBreak\b[^>]*\/>/gi, '\n')
    .replace(/<hp:tab\b[^>]*\/>/gi, '\t');

  const parts = [];
  const textRegex = /<hp:t\b[^>]*>([\s\S]*?)<\/hp:t>/gi;
  let match;
  while ((match = textRegex.exec(normalized)) !== null) {
    parts.push(decodeXml(match[1]));
  }
  return parts.join('');
}

async function translateTexts(items, targetLanguage, sourceLanguage, onProgress = null) {
  const translated = items.map(item => String(item || ''));
  const translatableCount = items.filter(item => shouldTranslateText(item)).length;
  log(`추출 항목: ${items.length}개, 실제 번역 호출: ${translatableCount}개`);

  for (let i = 0; i < items.length; i++) {
    const text = String(items[i] || '');
    if (shouldTranslateText(text)) {
      log(`항목 ${i + 1}/${items.length} 시작: ${text.length}자`);
      const startedAt = Date.now();
      translated[i] = await translateSingleItem(text, targetLanguage, sourceLanguage);
      log(`항목 ${i + 1}/${items.length} 완료: ${Math.round((Date.now() - startedAt) / 1000)}초`);
    }
    if (typeof onProgress === 'function') onProgress({ completed: i + 1, total: items.length, text });
  }

  return translated;
}

function shouldTranslateText(text) {
  return /[A-Za-z가-힣]/.test(String(text || ''));
}

async function translateSingleItem(text, targetLanguage, sourceLanguage) {
  if (process.env.HERMES_MOCK_TRANSLATION) {
    const delayMs = Number(process.env.HERMES_MOCK_DELAY_MS || 0);
    if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
    return process.env.HERMES_MOCK_TRANSLATION;
  }
  let translated = (await translateBatch([text], targetLanguage, sourceLanguage))[0];
  if (needsTargetLanguageRetry(translated, targetLanguage)) {
    log(`목표 언어 검증 재시도: ${String(text).slice(0, 40)}`);
    translated = (await translateBatch([text], targetLanguage, sourceLanguage, true))[0];
  }
  return translated;
}

function needsTargetLanguageRetry(text, targetLanguage) {
  const target = String(targetLanguage || '').toLowerCase();
  if (!target.includes('russian') && !target.includes('러시아')) return false;
  return /[A-Za-z]{3,}/.test(String(text || ''));
}

function makeBatches(items) {
  const batches = [];
  let batch = [];
  let chars = 0;

  for (let i = 0; i < items.length; i++) {
    const text = items[i] || '';
    if (!String(text).trim()) continue;

    if (batch.length && (batch.length >= MAX_BATCH_ITEMS || chars + String(text).length > MAX_BATCH_CHARS)) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(i);
    chars += String(text).length;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

async function translateBatchAdaptive(items, targetLanguage, sourceLanguage, label) {
  try {
    return await translateBatch(items, targetLanguage, sourceLanguage);
  } catch (err) {
    if (items.length <= 1) throw err;
    const mid = Math.ceil(items.length / 2);
    log(`${label} 실패 → 더 작은 단위로 분할 재시도 (${items.length}개 → ${mid}개 + ${items.length - mid}개): ${err.message || String(err)}`);
    const left = await translateBatchAdaptive(items.slice(0, mid), targetLanguage, sourceLanguage, `${label}-1`);
    const right = await translateBatchAdaptive(items.slice(mid), targetLanguage, sourceLanguage, `${label}-2`);
    return left.concat(right);
  }
}

async function translateBatch(items, targetLanguage, sourceLanguage, strictTargetOnly = false) {
  const prompt = [
    'You are a professional document translator for school/admin documents.',
    `Translate from ${sourceLanguage} to ${targetLanguage}.`,
    'Keep names, dates, numbers, school names, URLs, phone numbers, and document structure accurate.',
    'Do not summarize. Do not omit content. Do not add explanations.',
    'Translate every translatable word into the requested target language. Do not switch to English.',
    'When the target language is Russian, write normal Russian in Cyrillic except for URLs, formulas, codes, or unavoidable proper names.',
    strictTargetOnly ? 'IMPORTANT RETRY: The previous result contained English. Rewrite the entire translation only in the requested target language.' : '',
    'Return ONLY a valid JSON array of strings. Do not wrap it in markdown.',
    'Each input item must map to exactly one output string in the same order.',
    'Never split one input item into multiple array elements.',
    'If a translation contains line breaks, keep them inside that one string by escaping them as \\n.',
    'If an item is only punctuation/number/symbol, preserve it naturally.',
    '',
    'Input JSON array:',
    JSON.stringify(items)
  ].join('\n');

  const output = await runHermes(prompt);
  const parsed = parseJsonArray(output);
  if (!Array.isArray(parsed)) {
    throw new Error('번역 엔진 응답을 JSON 배열로 해석하지 못했습니다. 다시 시도해 주세요. 원문 일부: ' + output.slice(0, 300));
  }

  const normalized = normalizeTranslatedArray(parsed, items.length);
  if (!normalized) {
    throw new Error(`번역 엔진 응답 길이가 맞지 않습니다. 입력 ${items.length}개, 응답 ${parsed.length}개. 원문 일부: ` + output.slice(0, 300));
  }
  return normalized;
}

function normalizeTranslatedArray(parsed, expectedLength) {
  const strings = parsed.map(v => String(v));
  if (strings.length === expectedLength) return strings;
  if (expectedLength === 1 && strings.length > 1) {
    return [strings.join('\n')];
  }
  return null;
}

function runHermes(prompt) {
  return new Promise((resolve, reject) => {
    const provider = HERMES_TRANSLATOR_PROVIDER;
    const model = HERMES_TRANSLATOR_MODEL;
    const args = ['chat', '-Q', '--toolsets', 'safe', '--provider', provider, '--model', model, '-q', prompt];
    const child = spawn('hermes', args, {
      shell: false,
      env: { ...process.env, NO_COLOR: '1', HERMES_TRANSLATOR_PROVIDER: provider, HERMES_TRANSLATOR_MODEL: model },
      windowsHide: true
    });

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Hermes 번역 호출 시간이 초과되었습니다. 제한 시간 ${Math.round(HERMES_TIMEOUT_MS / 1000)}초를 넘었습니다. 서버가 자동으로 더 작은 단위로 재시도합니다.`));
    }, HERMES_TIMEOUT_MS);

    child.stdout.on('data', data => { stdout += data.toString(); });
    child.stderr.on('data', data => { stderr += data.toString(); });
    child.on('error', err => {
      clearTimeout(timer);
      reject(new Error('hermes 명령을 실행하지 못했습니다: ' + err.message));
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) {
        const detail = [stdout, stderr].filter(Boolean).join('\n').trim();
        return reject(new Error(`Hermes 번역 호출 실패(exit ${code}): ${detail}`));
      }
      resolve(stdout.trim());
    });
  });
}

function parseJsonArray(text) {
  const cleaned = normalizeModelOutput(text);
  const candidates = [cleaned];
  const balanced = extractBalancedArray(cleaned);
  if (balanced && balanced !== cleaned) candidates.push(balanced);

  for (const candidate of candidates) {
    const strict = tryParseJson(candidate);
    if (Array.isArray(strict)) return strict;
    const loose = parseLooseStringArray(candidate);
    if (Array.isArray(loose)) return loose;
  }
  return null;
}

function normalizeModelOutput(text) {
  return String(text)
    .replace(/\u001b\[[0-9;]*m/g, '')
    .trim()
    .replace(/^```(?:json)?/i, '')
    .replace(/```$/i, '')
    .trim();
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function extractBalancedArray(text) {
  const start = text.indexOf('[');
  if (start < 0) return null;

  let depth = 0;
  let inString = false;
  let quote = '';
  let escape = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (ch === '\\') {
        escape = true;
        continue;
      }
      if (ch === quote) {
        inString = false;
        quote = '';
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function parseLooseStringArray(text) {
  const source = extractBalancedArray(text);
  if (!source) return null;

  const items = [];
  let i = 0;
  const len = source.length;

  while (i < len && source[i] !== '[') i++;
  if (i >= len) return null;
  i++;

  const skipSpaceAndCommas = () => {
    while (i < len) {
      const ch = source[i];
      if (/\s/.test(ch) || ch === ',') {
        i++;
        continue;
      }
      break;
    }
  };

  while (i < len) {
    skipSpaceAndCommas();
    if (i >= len || source[i] === ']') break;

    const quote = source[i];
    if (quote !== '"' && quote !== "'") {
      // Bare token fallback: collect until next comma or closing bracket.
      let start = i;
      while (i < len && source[i] !== ',' && source[i] !== ']') i++;
      const token = source.slice(start, i).trim();
      if (token) items.push(token);
      continue;
    }

    i++;
    let value = '';
    while (i < len) {
      const ch = source[i++];
      if (ch === quote) break;
      if (ch === '\\') {
        if (i >= len) {
          value += '\\';
          break;
        }
        const esc = source[i++];
        switch (esc) {
          case '"':
          case "'":
          case '\\':
          case '/':
            value += esc;
            break;
          case 'b':
            value += '\b';
            break;
          case 'f':
            value += '\f';
            break;
          case 'n':
            value += '\n';
            break;
          case 'r':
            value += '\r';
            break;
          case 't':
            value += '\t';
            break;
          case 'u': {
            const hex = source.slice(i, i + 4);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
              value += String.fromCharCode(parseInt(hex, 16));
              i += 4;
            } else {
              value += 'u';
            }
            break;
          }
          default:
            value += esc;
        }
        continue;
      }
      value += ch;
    }
    items.push(value);
  }

  return items.length ? items : null;
}

function buildTranslatedHwpx(hwpx, translatedParagraphs) {
  const outZip = new AdmZip(hwpx.zip.toBuffer());
  let globalIndex = 0;

  for (const section of hwpx.sections) {
    const updatedXml = section.xml.replace(/<hp:p\b[\s\S]*?<\/hp:p>/g, pXml => {
      const translated = translatedParagraphs[globalIndex++] || '';
      const original = extractTextFromHwpxParagraph(pXml);
      if (!original.trim()) return pXml;
      return replaceHwpxParagraphText(pXml, translated);
    });
    outZip.updateFile(section.entryName, Buffer.from(updatedXml, 'utf8'));
  }
  return outZip;
}

function replaceHwpxParagraphText(pXml, translatedText) {
  let replacedFirst = false;
  const escaped = escapeXml(translatedText);
  const updated = pXml.replace(/<hp:t(\b[^>]*)>([\s\S]*?)<\/hp:t>/gi, (match, attrs) => {
    if (!replacedFirst) {
      replacedFirst = true;
      return `<hp:t${attrs}>${escaped}</hp:t>`;
    }
    return `<hp:t${attrs}></hp:t>`;
  });
  return updated;
}

function buildOutputName(original, targetLanguage, ext) {
  const base = path.basename(original, path.extname(original)).replace(/[\\/:*?"<>|]/g, '_');
  const lang = targetLanguage.replace(/[\\/:*?"<>|\s]+/g, '_');
  return `${base}_${lang}_번역본${ext}`;
}

function decodeXml(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? '파일 크기는 40MB를 넘을 수 없습니다.'
      : `파일 업로드 오류: ${err.message}`;
    return res.status(400).json({ ok: false, error: message });
  }
  if (err) {
    log(`요청 처리 실패: ${err.message || String(err)}`, 'error');
    return res.status(500).json({ ok: false, error: err.message || String(err) });
  }
  return next();
});

app.listen(PORT, () => {
  log(`한글 문서 번역기 실행 중: http://localhost:${PORT}`);
  log(`엔진: Hermes Agent CLI (${HERMES_TRANSLATOR_PROVIDER}/${HERMES_TRANSLATOR_MODEL}, safe toolset)를 hermes chat 명령으로 호출합니다.`);
});
