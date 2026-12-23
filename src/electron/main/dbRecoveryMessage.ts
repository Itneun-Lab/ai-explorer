import type { DbRecovery } from '../../daemon/store/dbBackup.js';

/** What the user is told after session.db was replaced at this start. */
export function dbRecoveryMessage(r: DbRecovery): { type: 'warning'; title: string; message: string; detail: string; buttons: string[]; noLink: boolean } {
  const when = r.backupAt === null ? null : new Date(r.backupAt).toLocaleString('ko-KR');
  return {
    type: 'warning', title: 'AI Explorer', buttons: ['확인'], noLink: true,
    message: when === null
      ? '탭 목록 파일이 손상되어 빈 목록으로 시작했습니다.'
      : `탭 목록 파일이 손상되어 ${when} 백업으로 되돌렸습니다.`,
    detail: (when === null
      ? '쓸 수 있는 백업이 없어 탭·그룹·예약을 되살리지 못했습니다.'
      : '그 뒤에 바뀐 탭·그룹·예약은 빠져 있을 수 있습니다.')
      + ' AI 대화 자체는 각 CLI의 기록에 남아 있습니다.'
      + `\n\n손상된 파일: ${r.brokenPath}`,
  };
}
