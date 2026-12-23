import { describe, expect, it } from 'vitest';
import { friendlyUpdateError } from './toolUpdateError';

describe('friendlyUpdateError', () => {
  it('explains each refusal the update route sends', () => {
    expect(friendlyUpdateError('Codex', 'binary-in-use')).toContain('아직 실행 중');
    expect(friendlyUpdateError('Codex', 'not-npm-install')).toContain('npm이 아닌');
    expect(friendlyUpdateError('Codex', 'cannot-verify')).toContain('확인하지 못해');
    expect(friendlyUpdateError('Codex', 'npm-root-unknown')).toContain('npm root -g');
    expect(friendlyUpdateError('Codex', 'updates-disabled')).toContain('AIE_NO_CLI_AUTOUPDATE');
  });
  it('passes anything else through', () => {
    expect(friendlyUpdateError('Codex', 'update-failed: npm exited 1')).toBe('update-failed: npm exited 1');
  });
});
