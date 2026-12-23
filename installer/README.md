# AI Explorer 설치본 (Windows .exe)

`installer/`는 Inno Setup 기반 설치본을 만드는 빌드 도구입니다. `AIExplorer-Setup-<version>-x64.exe`를
실행하면 `AI Explorer.exe`(Electron 창 + in-process daemon)가 설치됩니다.

## 파이프라인

```
vite build                → build/web/                 (웹 UI)
electron-vite build       → build/electron/            (main, preload + web·schema.sql 사본)
↓
electron-builder build --dir → build/app/win-unpacked/ (AI Explorer.exe + asar + native)
↓
installer/build.ps1 → iscc (build/app/win-unpacked를 직접 묶음) → dist/*.exe
```

빌드 중간 산출물은 모두 `build/`, 완성된 설치 파일은 `dist/`에 생깁니다(둘 다 git 무시).

## 무엇이 들어가나

| 항목 | 위치 | 설명 |
|---|---|---|
| Electron 본체 | `<install>\AI Explorer.exe` | Chromium 포함, ~150MB |
| asar 패키지 | `<install>\resources\app.asar` | TypeScript 컴파일 결과 (daemon + main + preload) |
| asar.unpacked | `<install>\resources\app.asar.unpacked\` | better-sqlite3, node-pty (.node) — 웹 UI·schema.sql은 asar 안 `build/electron/` |
| 설치 스크립트 | `<install>\post-install.ps1`, `<install>\post-uninstall.ps1` | Inno [Run]/[UninstallRun]에서 호출 |

포터블 Node는 더 이상 동봉하지 않습니다 — Electron이 자체 Node 런타임을 가집니다.

## 빌드 요건

1. **이 머신에 설치되어 있어야 하는 것**
   - Node 22+ (`npm install` + 빌드 체인용)
   - **Visual Studio Build Tools 2022** + **Spectre 완화 라이브러리** —
     native module rebuild에 필요
   - **Inno Setup 6.7 이상** — 컴파일러 `iscc.exe`가 PATH 또는 `C:\Program Files\Inno Setup 6\`에 있어야 함
     ```powershell
     winget install -e --id JRSoftware.InnoSetup
     ```
   - PowerShell 5.1 또는 7+

2. **타겟 머신 요건** — 사실상 없음. Electron이 Chromium + Node를 동봉하고, 첫 실행 때 필요한 디렉토리(`%APPDATA%\ai-explorer\`, `%LOCALAPPDATA%\ai-explorer\logs\`)는 자동 생성됩니다.

## 빌드

```bat
:: 가장 간단한 방법 — 저장소 루트의 배치 파일 (탐색기에서 더블클릭해도 됨)
:: 버전을 물어보고(Enter = package.json 버전), 다르면 package.json도 맞춘 뒤 빌드
build.bat
build.bat 3.5.2
```

```powershell
# 모든 단계 자동 — 시작 시 버전 입력 프롬프트
.\installer\build.ps1

# 비대화식 (명시적 버전)
.\installer\build.ps1 -Version 3.1.0
# 또는
$env:AIEX_VERSION='3.1.0'; .\installer\build.ps1

# Electron 빌드 스킵 (이미 build/app/win-unpacked/가 있을 때 iscc만 재실행)
.\installer\build.ps1 -SkipBuild

# 앱 폴더까지만 만들고 iscc 미실행 (iscc 미설치 환경에서 결과물 검증)
.\installer\build.ps1 -NoIscc
```

산출물: `dist\AIExplorer-Setup-<version>-x64.exe` (~150–200MB).

## 설치 시 동작

- 시작할 때(`setup.iss`): 이미 더 높은 버전이 설치돼 있으면(Uninstall 레지스트리의 `DisplayVersion`, 숫자 비교) 알리고 계속할지 묻습니다. 기본은 취소이고, "예"를 고르면 이전 버전으로 되돌려 설치합니다. `/VERYSILENT`·`/SILENT`·`/SUPPRESSMSGBOXES`에서는 묻지 않고 진행합니다.
- 실행 중인 `AI Explorer.exe`를 `--quit`으로 닫고, 안 닫히면 taskkill합니다. 그래도 남아 있으면(관리자 권한으로 켠 앱 등) 파일을 덮기 전에 안내 문구를 띄우고 멈춥니다.
- `post-install.ps1`: `%APPDATA%\ai-explorer\config.json`이 없으면 기본값으로 생성합니다(있으면 그대로 둠).
  - `dataPathConfirmed: false` — 첫 실행 때 데이터 폴더 선택 화면을 띄움
  - `dataPath`: `%USERPROFILE%\AI Explorer\Data`
- 설치 끝에 `AI Explorer.exe` 실행(Inno `[Run] postinstall`, 무인 설치에서는 건너뜀)

로그: `%LOCALAPPDATA%\ai-explorer\logs\post-install-<timestamp>.log`

## 제거 시 동작 (post-uninstall.ps1)

- 실행 중인 `AI Explorer.exe` 프로세스 종료
- `daemon.lock` 정리
- **사용자 데이터 보존** — `%APPDATA%\ai-explorer\session.db`, `dataPath` 폴더는 그대로. 재설치 시 그대로 복구됩니다. 완전 초기화 원하면 수동 삭제.

## 디버깅

- electron-builder 출력: `build/app/win-unpacked/` (이게 비어있으면 Stage 1 실패)
- 설치 파일 출력: `dist/` 디렉터리에 .exe 외 다른 게 있으면 그게 단서
- 설치 후 post-install 로그: `%LOCALAPPDATA%\ai-explorer\logs\post-install-*.log`
- Native module rebuild 실패: Visual Studio Build Tools의 Spectre 완화 라이브러리 설치 여부 확인

## 알려진 제약

- **미사이닝** — SmartScreen "확인된 게시자가 아닙니다" 경고. 사용자가 "추가 정보 → 실행"으로 한 번 통과.
- **자동 업데이트** — GitHub Releases의 새 버전을 받아 다시 켤 때 설치. 데이터 보존됨. 3.5.77 이하는 한 번 직접 설치
- **x64만 지원** — ARM은 별도 빌드 필요
