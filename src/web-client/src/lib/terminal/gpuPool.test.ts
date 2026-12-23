import { describe, expect, it } from 'vitest';
import { leaveGpu, MAX_GPU, takeGpu, type GpuUser } from './gpuPool';

describe('gpuPool', () => {
  it('takes the context of the hidden tab shown longest ago, never a shown one', () => {
    const dropped: number[] = [];
    const shown = new Set<number>([0]);
    const users: GpuUser[] = Array.from({ length: MAX_GPU + 3 }, (_, i) => ({ isShown: () => shown.has(i), dropGpu: () => dropped.push(i) }));
    for (let i = 0; i < MAX_GPU; i++) takeGpu(users[i]!);
    expect(dropped).toEqual([]);
    takeGpu(users[1]!); // shown again: now the most recent
    takeGpu(users[MAX_GPU]!);
    expect(dropped).toEqual([2]);
    leaveGpu(users[3]!); // closed
    takeGpu(users[MAX_GPU + 1]!);
    expect(dropped).toEqual([2]);
    takeGpu(users[MAX_GPU + 2]!);
    expect(dropped).toEqual([2, 4]);
    users.forEach(leaveGpu);
  });
});
