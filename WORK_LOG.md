# 작업 기록

## 2026-07-13

### 1차 구현 시작
- 문서 추출/변환용 Python 헬퍼 `tools/document_pipeline.py` 추가
- 지원 포맷: PDF, HWPX, HWP, DOCX, TXT/MD/CSV
- PDF: PyMuPDF 추출 + WeasyPrint PDF 렌더
- HWP: `hwp5html` 기반 추출
- HWPX: 템플릿 기반 editable 출력 생성

### 서버/화면 연결
- `/api/translate`가 추출 결과를 받아 번역 후 미리보기 HTML, PDF, HWPX를 함께 반환하도록 변경
- 프론트엔드에 번역 미리보기 iframe 추가
- PDF/HWPX 다운로드 버튼 추가
- 업로드 안내를 PDF/HWP/HWPX 지원에 맞게 갱신

### 검증
- `sample.txt` 번역 성공
- `translatedPdfBase64`, `translatedHwpxBase64` 생성 확인
- HWP 샘플 2종 추출 확인
- HWP 샘플 1종 API 번역 성공 확인

### 재실행
```bash
cd "/mnt/c/Users/user/Desktop/한글문서_번역기"
node server.js
```

---

## 2026-07-13 16:32 KST — (학교) 원문 레이아웃 보존 번역 및 HWPX 멈춤 문제 수정

### 작업 목표
- 한국어 원문 PDF/HWPX의 표, 지도, 선, 답안칸, 여백과 페이지 배치를 유지하고 언어만 번역문으로 교체한다.
- PDF/HWPX/HTML/TXT 출력 버튼을 실제 생성기에 연결하고, 결과를 실제 프로그램에서 검증한다.
- PDF에서 생성한 HWPX가 한글 2024에서 열리다가 멈추거나 종료되는 문제를 해결한다.

### 비교한 입력·출력
- 원문 PDF: `C:\Users\user\Downloads\원문.pdf` 및 후속 `빈 문서 2` 계열
- 기존 번역 결과: PDF, HTML, HWPX, TXT
- 기존 결과는 원문 좌표와 표 구조를 버리고 새 문서로 재조판하여 지도·선·셀·답안칸이 소실되거나 텍스트가 겹쳤다.

### 핵심 설계 결정

#### 1. PDF 입력 — 좌표 덮어쓰기 방식
- PyMuPDF로 페이지별 텍스트 줄의 `bbox`, 글꼴 크기, 굵기, 색상, 페이지 좌표를 추출한다.
- 원본 페이지의 텍스트만 redaction으로 제거하고 이미지·선·도형은 그대로 보존한다.
- 표 셀과 네 개의 선으로 그린 사각형을 텍스트 컨테이너로 감지한다.
- 같은 셀의 동일 기준선 스팬과 인접 줄을 먼저 하나의 번역 단위로 병합한다.
- 러시아어는 DejaVu Serif/Sans 계열 글꼴로 삽입하고, 셀 안에서 자동 줄바꿈·축소한다.
- 원문 PDF를 일반 HTML로 재조판하지 않는다.

#### 2. PDF 미리보기·HTML
- 번역 PDF 자체를 `<embed type="application/pdf">`로 미리보기 HTML에 포함한다.
- HTML 다운로드도 단순 텍스트가 아니라 이 레이아웃 보존 미리보기 HTML을 사용한다.

#### 3. HWPX 입력 — 편집 가능한 원본 보존
- 원본 HWPX ZIP을 템플릿으로 유지한다.
- `Contents/section*.xml`의 비어 있지 않은 `<hp:t>` 노드를 `section + text_index`로 추출한다.
- 번역 시 해당 텍스트 노드 값만 교체한다.
- 표, 셀 병합, 이미지, 글자 속성, `BinData/`, 페이지 설정은 그대로 복사한다.
- 같은 텍스트로 왕복 생성한 HWPX 렌더 SVG SHA-256이 원본과 완전히 동일함을 확인했다.

#### 4. PDF 입력 → HWPX
- PDF에는 편집 가능한 HWPX 표/런 의미 구조가 없으므로 시각 보존용 이미지형 HWPX로 생성한다.
- 이 HWPX는 모양은 유지하지만 글자 개별 편집은 어렵다.
- 번역 PDF 각 페이지를 PNG로 렌더하고 HWPX `BinData/`에 삽입한다.
- 그림은 페이지 전체에 떠 있게 두지 않고 한글의 인쇄 가능 본문 영역 안에 비율 유지 배치한다.

### 한글 프로그램 멈춤/충돌 원인과 수정

#### 증상
- 생성된 HWPX가 한글 2024에서 열리다가 멈추거나 한글 프로그램이 종료됐다.
- Windows Application 로그: `hwp.exe 13.0.0.1408`, `HwpApp.dll`, 예외 `c0000005`.

#### 조사 결과
- 문제 HWPX는 ZIP 검사, XML 파싱, AI/MCP SVG 렌더링은 모두 통과했다.
- 그러나 앱의 기존 `templates/base_template.hwpx` 자체를 한글 2024로 열어도 동일하게 충돌했다.
- 따라서 이미지 크기만의 문제가 아니라 **손으로 만든 최소 HWPX 기본 템플릿의 한글 2024 비호환**이 근본 원인이었다.
- 실제 한글에서 만든 정상 문서 `2026학년도 무상우유 제공 안내.hwpx`는 정상적으로 열렸다.

#### 수정
- 정상 한글 문서의 `header.xml`, 섹션 속성, 콘텐츠 패키지 구조를 유지하고 본문만 비운 `templates/safe_base_template.hwpx`를 생성했다.
- `server.js`의 PDF 기반 HWPX 생성 템플릿을 `safe_base_template.hwpx`로 변경했다.
- 원래 페이지 여백을 유지한다.
- 그림 크기는 인쇄 가능 본문 영역에 맞춰 비율 유지 축소한다.
- 그림 위치 속성은 `flowWithText=1`, `allowOverlap=0`, `vertRelTo=PARA`, `horzRelTo=PARA`로 설정한다.
- 기존 비정상 `base_template.hwpx`는 더 이상 서버 생성에 사용하지 않는다.

### 실제 검증 결과
- PDF: 원본과 동일한 페이지 크기 `595 × 841`, 선 73개, 지도 이미지 1개 유지 확인.
- HTML: 번역 PDF data URI 내장 확인.
- HWPX 구조: ZIP/XML 정상, 페이지·이미지·BinData 확인.
- 수정본 실제 한글 2024 열기 테스트:
  - 25초 후 `Hwp` 프로세스 `Responding=True`
  - 새 Windows Application Error 이벤트 없음
  - API가 직접 반환한 HWPX도 같은 방식으로 정상 확인
- 직접 확인용 수정 파일:
  - `C:\Users\user\Downloads\빈 문서 2_Russian_번역본_정상열림.hwpx`
- 문제가 있는 이전 다운로드 파일(`...번역본.hwpx`, `(1)`, `(2)`, `한글멈춤수정`)은 사용하지 않는다.

### 수정 파일
- `server.js`
  - PDF 좌표 보존 PDF 생성 연결
  - PDF 미리보기 HTML 내장
  - PDF 입력용 이미지형 HWPX 연결
  - 러시아어 영어 혼입 재시도
  - 테스트 환경변수 `HERMES_MOCK_TRANSLATION` 지원
  - `safe_base_template.hwpx` 사용
- `public/index.html`
  - HTML 다운로드가 `previewHtml`을 저장하도록 변경
- `tools/document_pipeline.py`
  - PDF 줄/셀/도형 좌표 추출·병합·오버레이
  - HWPX 텍스트 런 단위 추출·교체
  - PDF→이미지형 HWPX 생성
  - 한글 안전 그림 배치 방식 적용
- `templates/safe_base_template.hwpx`
  - 실제 한글 생성 문서를 기반으로 만든 안전 빈 템플릿
- `document-translation-workflows` 스킬
  - 최소 HWPX 템플릿이 파서/렌더러를 통과해도 실제 한글에서 충돌할 수 있다는 검증 규칙 추가

### 백업
- `backups/layout-preserve_20260713_144649/`
- `backups/document_pipeline_before_hwpx_freeze_fix_20260713_160003.py`

### 현재 서버 상태 (2026-07-13 16:32 KST)
- 문서 번역기: `http://localhost:8091` / `/api/health` HTTP 200
- 스마트 안내장: `http://localhost:8080` / `/api/status` HTTP 200
- 문서 번역기 실제 실행:
```bash
cd "/mnt/c/Users/user/Desktop/한글문서_번역기"
PORT=8091 npm start
```

### 다음 작업
1. 사용자가 실제 러시아어 PDF/HWPX의 글자 크기·줄바꿈·여백을 눈으로 확인한다.
2. PDF 입력 화면에 `HWPX는 모양 보존용 이미지 문서이며 개별 글자 편집 불가` 안내를 명확히 표시한다.
3. 출력 파일명의 한글이 `ë¹_ ë¬¸...`처럼 깨지는 업로드 파일명 인코딩 문제를 수정한다.
4. 원본의 마지막 빈 페이지를 HWPX에서도 유지할지, trailing blank page만 제거할지 사용자 기준을 정한다.
5. 다중 페이지·가로 방향 PDF를 실제 HWP 2024에서 추가 회귀 테스트한다.
6. 긴 문서 번역 진행률·취소 기능을 추가한다.

### 다음 세션 재개 체크리스트
1. `http://127.0.0.1:8091/api/health` 확인.
2. 반드시 `templates/safe_base_template.hwpx` 사용 여부 확인.
3. 테스트 모드는 `PORT=8093 HERMES_MOCK_TRANSLATION='...' npm start`로 실행하고, 완료 후 종료한다.
4. HWPX는 MCP 렌더링만으로 정상 판정하지 않는다. 실제 `hwp.exe`로 열고 `Responding=True`와 Windows Application Error 신규 발생 여부를 확인한다.
5. 이어서 작업할 때 이 `WORK_LOG.md`의 2026-07-13 항목을 먼저 읽는다.

---

## 2026-07-14 08:23 KST — (학교) 지속 보완 1차 점검 및 한글 파일명·화면 개선

### 분석 결과
- 프로젝트는 Node.js Express 서버(`server.js`)와 Python 문서 변환기(`tools/document_pipeline.py`)로 구성됨.
- 현재 소스는 약 2,379줄이며 Git 저장소와 자동 회귀 테스트가 없었음.
- 기준선에서 Node/Python 구문 검사와 의존성 검사는 통과했으나 서버는 꺼져 있었음.
- 한글 업로드명 `한글 샘플.txt`가 `í\x95\x9c...` 형태로 깨지고, PDF/HWPX 다운로드 파일명도 함께 깨지는 문제를 실제 재현함.
- 번역 미리보기 카드가 2열 중 왼쪽 절반만 차지해 오른쪽에 큰 빈 공간이 있었고, iframe CSS가 정의되지 않은 `--border` 변수를 사용함.
- PDF 입력에서 생성되는 HWPX가 이미지형이며 개별 글자 편집이 어렵다는 안내가 화면에 없었음.
- 실행 안내의 포트가 README/배치/이전 작업 기록 사이에서 8090과 8091로 혼재함.

### 수정 내용
- `server.js`
  - Multer가 UTF-8 파일명을 Latin-1로 해석해 생기는 한글·CJK·키릴 문자 깨짐을 안전하게 복구하는 `normalizeUploadFilename()` 추가.
  - 40MB 초과 및 Multer 업로드 오류를 JSON 오류로 반환하는 전역 오류 처리 추가.
- `public/index.html`
  - PDF 입력 시 이미지형 HWPX의 편집 한계를 노란 안내 상자로 표시.
  - HWPX 입력 시 원본 구조를 유지한 편집 가능한 결과임을 표시.
  - 미리보기 카드를 전체 폭으로 확장하고 iframe 높이를 680px로 조정.
  - 잘못된 `var(--border)`를 `var(--line)`으로 수정.
  - 비 JSON 서버 오류도 사용자가 이해할 수 있는 메시지로 처리.
- `start_translator.bat`
  - 전체 ASCII/CRLF로 정리하고 `%~dp0` + `wsl.exe --cd`로 현재 프로젝트 위치에서 실행.
  - 서버 시작 후 `http://127.0.0.1:8090` 자동 열기.
- `README.md`
  - 기본 포트를 8090으로 명시하고 PDF/HWPX 편집성 차이와 테스트 방법을 추가.
- `tests/smoke_test.js`, `npm test`
  - 모의 번역 서버를 별도 포트에 자동 실행.
  - 한글 파일명, 오류 응답, PDF 헤더, HWPX ZIP/핵심 항목, 화면 회귀를 자동 검증.

### 백업
- `backups/first-maintenance_20260714_081358/`

### 실제 검증
- `node --check server.js`, `node --check tests/smoke_test.js`, `python3 -m py_compile tools/document_pipeline.py` 통과.
- `npm test` 통과: 한글 파일명 정상, PDF 15,354바이트, HWPX 6,396바이트, 문단 3개.
- 실제 Hermes 운영 번역 통과:
  - 입력: `한글 실제점검.txt`
  - 러시아어 결과: `Здравствуйте. Это фактическая проверка перевода школьных документов.`
  - PDF: 16,734바이트, 1쪽, 텍스트 포함.
  - HWPX: 6,461바이트, ZIP 정상, 11개 항목, `Contents/section0.xml` 확인.
- 브라우저 확인: 미리보기 폭 1,134px/전체 그리드 1,180px, PDF 안내 표시 정상.
- 운영 서버: `http://127.0.0.1:8090`, `/api/health` HTTP 200.

### 다음 우선순위
1. 긴 문서의 실시간 진행률 표시와 안전한 취소 기능.
2. 다중 페이지·가로 방향 PDF의 PDF/HWPX 회귀 샘플 추가.
3. HWP·DOCX·HWPX 형식별 자동 구조 비교 테스트 확대.
4. `translation.log` 회전 또는 크기 제한 적용.


## 2026-07-14 13:00:56 KST — (학교) Hermes 번역 호출 실패(exit 1) 수정

### 증상
- `http://127.0.0.1:8090/`에서 번역 요청 시 `Hermes 번역 호출 실패(exit 1): session_id: 20260714_125020_b134ce` 발생.
- `translation.log` 확인 위치: `2026-07-14T03:50:24.159Z` 부근.

### 원인
- `server.js`의 `runHermes()`가 `hermes chat -Q --toolsets safe -q ...`만 호출해 현재 Hermes 기본 모델/프로바이더를 그대로 사용함.
- 기본 호출이 OpenRouter 무료 모델 한도에 걸려 `HTTP 429 Rate limit exceeded: free-models-per-day-high-balance`로 종료됨.
- 기존 오류 처리에서 stderr가 있으면 stdout의 실제 429 메시지가 로그에 잘 보이지 않을 수 있었음.

### 수정
- `server.js`
  - `HERMES_TRANSLATOR_PROVIDER` 기본값을 `openai-codex`로 설정.
  - `HERMES_TRANSLATOR_MODEL` 기본값을 `gpt-5.5`로 설정.
  - Hermes 호출 인자에 `--provider`, `--model`, `--toolsets safe`를 명시.
  - 실패 시 stdout과 stderr를 함께 묶어 실제 원인을 로그에 남기도록 수정.
  - `/api/health`와 시작 로그의 엔진 문구를 실제 기본값에 맞게 수정.
- `README.md`
  - Hermes 호출 예시를 `openai-codex / gpt-5.5` 기준으로 갱신.

### 백업
- `backups/hermes_translation_provider_fix_20260714_125653/`

### 검증
- 기본 Hermes 호출 재현: exit 1, HTTP 429 확인.
- 고정 Hermes 호출 검증: `openai-codex / gpt-5.5`로 `['Здравствуйте']` 형태 JSON 배열 반환 성공.
- `node --check server.js` 통과.
- `npm test` 통과.
- 8090 서버 재시작 완료.
- `/api/health` HTTP 200: `Hermes Agent CLI (openai-codex/gpt-5.5, safe toolset)` 확인.
- 실제 업로드 번역 검증:
  - 파일: `최종점검.txt`
  - 러시아어 번역 성공.
  - PDF 16,148바이트 생성.
  - HWPX 6,465바이트 생성.


## 2026-07-14 15:16:36 KST — 번역 검토·수정 저장, 진행률, 다운로드 상태, HWPX 열기 수정

### 요청
- 번역자가 문맥을 확인하여 번역 결과를 직접 수정하고 저장할 수 있어야 함.
- 번역 진행 중인지와 몇 % 진행됐는지 표시.
- 다운로드 준비/시작 여부 표시.
- 번역 미리보기 삭제.
- 다운로드 HWPX가 한컴에서 열리지 않는 문제 수정.

### 원인 조사
- 기존 `/api/translate`는 전체 작업이 끝날 때까지 응답하지 않는 단일 POST라 중간 진행률을 알 수 없었음.
- 번역 결과 textarea가 `readonly`였고, 수정 결과를 PDF/HWPX로 다시 만드는 API가 없었음.
- 다운로드 Blob URL을 클릭 직후 즉시 폐기하여 브라우저에 따라 저장 안정성이 떨어질 수 있었음.
- PDF 입력은 번역 PDF 페이지를 PNG 그림으로 넣은 이미지형 HWPX를 생성했음.
- 이미지형 HWPX는 ZIP/MCP 검사는 통과했지만 한컴 2024에서 프로세스가 즉시 종료되고 Application Error가 발생함.
- 예전 `정상열림.hwpx` 기준 파일도 현재 한컴 2024에서는 동일하게 충돌하여 이미지형 HWPX 경로를 안정적으로 사용할 수 없음을 확인함.
- 안전 템플릿의 첫 문단은 섹션 속성만 있고 `<hp:t>`가 없는데, 기존 텍스트형 HWPX 생성기가 여기에 문자열을 치환하려 해 실제 번역 문단이 빠지는 버그도 발견함.

### 구현
- `server.js`
  - `POST /api/jobs`: 비동기 번역 작업 시작, 즉시 job ID 반환.
  - `GET /api/jobs/:id`: 상태, 단계, 0~100% 진행률 조회.
  - 항목별 완료 시 `번역 진행 중 · n/N 항목`과 퍼센트 갱신.
  - `POST /api/jobs/:id/save`: 사용자가 수정한 번역문으로 TXT/PDF/HWPX 재생성.
  - `GET /api/jobs/:id/download/:format`: TXT/PDF/HWPX 바이너리 다운로드.
  - 작업 결과는 2시간 보관 후 자동 정리.
  - PDF/HWP/DOCX/TXT 입력의 HWPX는 충돌하는 이미지형 대신 편집 가능한 텍스트형으로 생성.
  - 원본 HWPX 입력은 기존 구조 보존 경로 유지.
- `public/index.html`
  - 진행 바, 진행률 %, 현재 단계 표시 추가.
  - 번역 결과 textarea 수정 가능.
  - `수정 내용 저장` 버튼 추가.
  - 다운로드 파일 준비 중/브라우저 저장 시작 상태 표시 추가.
  - Blob URL을 30초 뒤 폐기하도록 변경.
  - 번역 미리보기 카드와 HTML 다운로드 제거.
- `tools/document_pipeline.py`
  - 원본 `hwpx-run` 블록이 있을 때만 템플릿 구조 보존 경로 사용.
  - 일반 문서는 섹션 설정 문단을 보존하고 각 번역 줄을 실제 `<hp:p><hp:run><hp:t>` 문단으로 생성.
- `tests/smoke_test.js`
  - 비동기 작업, 진행률 범위, 수정 저장, TXT/HWPX 다운로드, HWPX 수정 문장 포함, UI 회귀 자동 검증 추가.

### 백업
- `backups/edit_progress_hwpx_fix_20260714_150039/`

### 검증
- `node --check server.js`, `node --check tests/smoke_test.js`, `python3 -m py_compile tools/document_pipeline.py` 통과.
- `npm test` 통과.
- 실제 Hermes 운영 작업:
  - job ID `c6e5a41f-a77d-460c-aa75-8690a7ef8e78`
  - 진행률 10% → 32% → 53% → 100% 확인.
  - 3개 문장 러시아어 번역 35초 완료.
  - 수정 저장 API HTTP 200, `edited=true` 및 수정문 일치 확인.
  - 수정 TXT 69바이트, PDF 15,952바이트, HWPX 6,498바이트 다운로드 HTTP 200.
- 수정 HWPX 검증:
  - `mimetype` 첫 ZIP 엔트리/무압축, `testzip()` 오류 없음.
  - MCP에서 두 수정 문장 모두 추출.
  - 한컴 2024 실제 열기: `Responding=True`, 창 제목 정상, 신규 Application Error 0건.
- 브라우저 시각 확인:
  - 미리보기 없음.
  - 업로드/언어/번역 시작과 원문/번역 수정 영역 배치 정상.
  - 수정 저장 버튼, 가이드 문구, 겹침·잘림 없음.
- 운영 서버: `http://127.0.0.1:8090`, 새 코드로 실행 중.


## 2026-07-14 15:29:35 KST — 긴 문서 진행률 응답 비동기 보강

- 백그라운드 코드 분석에서 Python 문서 파이프라인이 `spawnSync()`로 실행되어, 큰 문서 추출/PDF/HWPX 생성 중 Express 상태 조회가 잠깐 막힐 수 있음을 확인함.
- `server.js`의 추출·PDF·HWPX Python 호출을 모두 비동기 `spawn()` + Promise 방식으로 변경함.
- 파이프라인 최대 실행시간 5분(`PIPELINE_TIMEOUT_MS`)과 출력 상한 25MB를 유지·명시함.
- 회귀 테스트에 `spawnSync('python3', ...)` 금지 조건을 추가함.
- 비동기 폴링에 맞게 테스트 대기 상한을 5초에서 20초로 조정함.
- 백업: `backups/async_pipeline_20260714_152251/`
- 검증: `node --check` 및 `npm test` 통과, 운영 `/api/health` HTTP 200, 8090 새 서버 재시작 완료.


## 2026-07-14 16:11:12 KST — PDF 입력·PDF 출력 전용 전환

### 요청
- 입력은 PDF만 허용하고, 출력도 PDF만 제공하도록 단순화.

### 구현
- `server.js`
  - `.pdf` 확장자와 `%PDF` 파일 서명을 모두 확인하는 `isPdfUpload()` 추가.
  - `/api/jobs`, `/api/translate`에서 PDF가 아닌 파일을 HTTP 400으로 거절.
  - 비동기 번역 완료 시 PDF만 생성하고 job artifact도 `pdf`만 보관.
  - 수정 저장 시 수정 내용을 반영한 PDF만 재생성.
  - `/download/pdf`만 허용하고 TXT/HWPX 요청은 HTTP 404.
  - 동기 호환 API 응답에서 HWPX·미리보기 HTML 필드 제거.
  - 수정 PDF에 들어가던 과거 `미리보기는 원본 구조...` 문구 제거.
- `public/index.html`
  - 제목을 `PDF 문서 번역기`로 변경.
  - 파일 선택 `accept=.pdf`, PDF 파일만 지원 안내 적용.
  - PDF 번역 시작/번역본 PDF 다운로드 버튼만 유지.
  - TXT/HWPX/DOCX 관련 버튼·안내·스크립트 제거.
  - 진행률, 원문 추출, 번역 결과 수정, 수정 저장 기능은 유지.
- `tests/smoke_test.js`
  - PyMuPDF로 실제 테스트 PDF를 생성.
  - 비 PDF 거절, PDF 번역, 진행률, 수정 저장, PDF 다운로드, TXT/HWPX 차단, PDF 전용 UI를 회귀 검사.
- `README.md`, `package.json`을 PDF 전용 설명으로 변경.

### 검증
- `node --check server.js`, `node --check tests/smoke_test.js`, Python 구문 검사 통과.
- `npm test` 통과: 번역 PDF 227,488바이트, 수정 PDF 14,126바이트.
- 운영 실제 Hermes PDF 번역:
  - TXT 업로드 HTTP 400.
  - PDF 작업 진행률 3% → 10% → 80% → 100%.
  - 결과 필드에 HWPX 없음.
  - 수정 저장 HTTP 200, 수정 PDF 다운로드 HTTP 200.
  - TXT/HWPX 다운로드 HTTP 404.
  - 수정 PDF 1페이지, 수정 러시아어 문장 포함 확인.
- 브라우저 시각 확인: PDF 전용 화면, 다른 형식 안내 없음, 겹침·잘림 없음.
- 운영 서버 `http://127.0.0.1:8090`, `/api/health` HTTP 200.

### 백업
- `backups/pdf_only_20260714_155610/`
