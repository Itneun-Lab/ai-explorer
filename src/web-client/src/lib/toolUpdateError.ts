/** The daemon's /api/tools/update refusals in words, for 설정 › CLI 버전 and
 *  the setup guide's 설치 button. `msg` is the HttpError message (the
 *  daemon's error code); anything not listed comes back unchanged. */
export function friendlyUpdateError(label: string, msg: string): string {
  if (msg.includes('not-npm-install')) {
    return `${label}는 npm이 아닌 설치 프로그램으로 설치되어 있어 스스로 업데이트합니다. 앱에서 npm으로 설치하면 같은 CLI가 두 벌 생기므로 업데이트하지 않았습니다.`;
  }
  if (msg.includes('binary-in-use')) {
    return `${label}가 아직 실행 중이라 업데이트하지 않았습니다. 다른 터미널에서 실행 중인 ${label}까지 모두 종료한 뒤 다시 시도하세요.`;
  }
  if (msg.includes('cannot-verify')) {
    return `${label}가 실행 중인지 확인하지 못해 업데이트하지 않았습니다. 실행 중에 덮어쓰면 CLI가 손상될 수 있습니다. 잠시 후 다시 시도하거나, ${label}를 모두 종료한 뒤 터미널에서 직접 업데이트하세요.`;
  }
  if (msg.includes('npm-root-unknown')) {
    return `npm의 전역 설치 폴더를 확인하지 못해(npm root -g 실패) ${label}를 설치·업데이트하지 않았습니다. 폴더를 모르면 실행 중인지도, 설치 후 파일이 온전한지도 확인할 수 없습니다. 터미널에서 npm root -g가 폴더를 출력하는지 확인한 뒤 다시 시도하세요.`;
  }
  if (msg.includes('updates-disabled')) {
    return '이 실행에서는 CLI 설치·업데이트가 꺼져 있습니다(시험·샌드박스용 AIE_NO_CLI_AUTOUPDATE=1). 이 환경변수 없이 앱을 실행하면 다시 사용할 수 있습니다.';
  }
  return msg;
}
