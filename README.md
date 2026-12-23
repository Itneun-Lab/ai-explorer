# AI Explorer

Claude Code·Codex 같은 AI 코딩 CLI 여러 개를 한 창의 탭과 분할 화면으로 띄우고, 창을 닫거나 재부팅해도 같은 대화로 이어 쓰게 해 주는 Windows 앱입니다. CLI는 따로 설치하고 로그인해야 하며, 계정과 요금은 각 서비스의 조건을 따릅니다.

## 내려받기

[GitHub Releases](https://github.com/Itneun-Lab/ai-explorer/releases)에서 `AIExplorer-Setup-<버전>-x64.exe`를 받아 실행합니다. 사용자 단위로 설치하므로 관리자 권한은 필요 없습니다.

- 지원 환경: Windows 10/11 x64
- 설치 파일에 코드 서명이 없어 "Windows의 PC 보호"(SmartScreen) 경고가 뜰 수 있습니다. 아래 방법으로 파일을 확인한 뒤 **추가 정보 → 실행**을 누릅니다.

### SHA-256 확인

같은 릴리스의 `.sha256` 파일도 받아, PowerShell에서 두 값이 같은지 비교합니다.

```powershell
(Get-FileHash .\AIExplorer-Setup-<버전>-x64.exe -Algorithm SHA256).Hash.ToLower()
Get-Content .\AIExplorer-Setup-<버전>-x64.exe.sha256
```

해시 비교는 내려받다가 파일이 손상되지 않았는지 확인하는 것입니다. 서명을 대신하지는 않습니다.

## 자동 업데이트

설치본은 GitHub Releases에 새 버전이 있는지 하루에 한 번 확인하고, 있으면 받아 SHA-256을 맞춰 본 뒤 화면 위에 알립니다. 앱을 쓰는 동안 스스로 설치하지 않으며, 알림에서 업데이트를 누르거나 앱을 다시 켤 때 설치합니다. 설치할 때는 실행 중인 CLI가 끝납니다. 설정의 "새 버전 자동 확인"을 끌 수 있고, 그때는 앱 정보의 "업데이트 확인"으로 직접 확인합니다. 3.5.77 이하를 쓰고 있다면 새 버전을 한 번 직접 설치해야 합니다.

## 데이터 처리 안내

- **PC에 저장**: 설정과 세션 목록은 `%APPDATA%\ai-explorer\`에, 로그는 `%LOCALAPPDATA%\ai-explorer\logs\`에 저장합니다. 탭의 터미널 입출력 기록(입력한 글과 CLI 출력 전부)은 첫 실행 때 고른 데이터 폴더에 저장하며, 보존 기간은 설정에서 정합니다. 터미널에 붙여 넣은 비밀값도 기록에 남습니다. 앱을 제거해도 이 데이터는 남습니다.
- **외부 전송**
  - 사용량 패널을 열 때만 각 CLI에 저장된 로그인 정보로 `api.anthropic.com`(Claude)과 `chatgpt.com`(Codex)의 사용량을 조회합니다. Antigravity는 `agy usage --json`을 실행합니다. 토큰은 갱신하지 않습니다.
  - 앱을 시작할 때 `registry.npmjs.org`에서 CLI 최신 버전을 확인하고 자동 업데이트합니다. 기본은 켜짐이며 설정에서 끌 수 있습니다.
  - 위의 새 버전 확인과 내려받기는 GitHub에 접속합니다.
  - 원격 웹(기본 꺼짐)을 켠 경우에만 다른 기기의 브라우저가 이 PC의 앱에 접속하고, 완료 알림을 브라우저 푸시 서비스로 보냅니다.
- 앱이 AI 서비스에 프롬프트를 직접 보내지는 않습니다. 대화는 각 CLI가 해당 서비스와 주고받습니다.

## 소스에서 빌드

Windows, Node.js 22 이상, Visual Studio C++ Build Tools(Spectre 완화 라이브러리 포함), Inno Setup 6.7 이상이 필요합니다.

```powershell
npm ci
npm run start:electron     # 개발 실행
.\build.bat <버전>          # 설치 파일: dist\AIExplorer-Setup-<버전>-x64.exe
```

## 라이선스

[Apache License 2.0](LICENSE). 함께 배포하는 제3자 구성요소는 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)를, Electron·Chromium은 설치 폴더의 `LICENSE.electron.txt`와 `LICENSES.chromium.html`을 참고합니다.

## 문의

[GitHub Issues](https://github.com/Itneun-Lab/ai-explorer/issues)에 남겨 주세요.
