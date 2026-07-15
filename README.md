# PDF 문서 번역기

PDF 파일을 업로드하여 러시아어·중국어·영어 등으로 번역하고, 번역자가 문맥을 검토·수정한 뒤 번역본 PDF로 내려받는 로컬 웹사이트입니다.

## 주요 기능

- PDF 파일만 업로드 가능
- 번역 항목 진행률과 현재 단계 실시간 표시
- PDF 원문 추출 결과와 번역 결과 표시
- 번역 결과 직접 검토·수정 후 저장
- 수정 내용을 반영한 PDF 재생성
- PDF 다운로드 준비/브라우저 저장 시작 상태 표시
- 별도 미리보기 없이 원문과 번역문 편집 영역에 집중한 화면

## 실행

### Windows

1. `start_translator.bat` 파일을 더블클릭합니다.
2. 서버가 준비되면 `http://127.0.0.1:8090`이 자동으로 열립니다.

### Hermes/WSL 터미널

```bash
cd "/mnt/c/Users/user/Desktop/한글문서_번역기"
npm start
```

기본 포트는 `8090`입니다. 다른 포트가 필요하면 `PORT=8091 npm start`처럼 지정합니다.

## 입력과 출력

- 입력: `.pdf` 파일만 지원, 최대 40MB
- 출력: 번역본 `.pdf`만 제공
- PDF가 아닌 파일 또는 확장자만 PDF로 바꾼 파일은 서버에서 거절합니다.
- 수정 내용을 저장하면 다운로드 PDF가 수정본으로 다시 생성됩니다.

## 번역 엔진

```bash
hermes chat -Q --toolsets safe --provider openai-codex --model gpt-5.5 -q "번역 프롬프트"
```

기본값은 `openai-codex / gpt-5.5`입니다. 필요하면 `HERMES_TRANSLATOR_PROVIDER`, `HERMES_TRANSLATOR_MODEL` 환경변수로 바꿀 수 있습니다.

## 점검

실제 AI 호출 없이 다음 회귀 흐름을 검사합니다.

```text
PDF 아닌 파일 거절 → PDF 업로드 → 진행률 조회 → 번역 → 수정 저장 → PDF 다운로드
```

```bash
npm test
```
