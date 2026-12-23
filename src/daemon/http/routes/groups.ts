import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { MetadataStore } from '../../store/MetadataStore.js';
import type { SessionManager } from '../../session/SessionManager.js';
import { GROUP_COLORS, type GroupColor, type TabGroupRow } from '../../types/session.js';

/**
 * 세로탭 그룹 (screen style 'groups'): CRUD for groups, slot moves for tabs,
 * and the screen the client is showing. The visible tab ids are kept in
 * memory only — the idle-suspend monitor must never end a tab that is on
 * screen, and the client reports them again on every load.
 */

export class GroupView {
  private visible = new Set<string>();
  setVisible(ids: readonly string[]): void { this.visible = new Set(ids); }
  isVisible(id: string): boolean { return this.visible.has(id); }
}

/** ui_state key holding the last screen ("g:<groupId>" / "t:<sessionId>"). */
export const GROUP_SCREEN_KEY = 'groupScreen';

const LAYOUT = { type: 'string', enum: ['two', 'four'] } as const;
const NAME = { type: 'string', minLength: 1, maxLength: 60 } as const;
const SLOT = { anyOf: [{ type: 'integer', minimum: 0, maximum: 3 }, { type: 'null' }] } as const;
const COLOR = { type: 'string', enum: [...GROUP_COLORS] } as const;
const NULLABLE_COLOR = { anyOf: [COLOR, { type: 'null' }] } as const;
// A type list, not anyOf: Fastify's coerceTypes turns null into 0 in an
// anyOf's integer branch, which would keep a group closed ("reopened" at 0).
const NULLABLE_TIME = { type: ['integer', 'null'], minimum: 0 } as const;
const NULLABLE_ID = { anyOf: [{ type: 'string', minLength: 1, maxLength: 100 }, { type: 'null' }] } as const;

export interface GroupRoutesDeps {
  store: MetadataStore;
  sm: SessionManager;
  view: GroupView;
  now?: () => number;
  idGen?: () => string;
}

export function registerGroupRoutes(f: FastifyInstance, deps: GroupRoutesDeps): void {
  const { store, sm, view } = deps;
  const now = deps.now ?? Date.now;
  const idGen = deps.idGen ?? (() => `g${randomUUID().replace(/-/g, '').slice(0, 10)}`);

  f.get('/api/groups', async () => ({
    groups: store.listGroups(),
    screen: store.getUiState(GROUP_SCREEN_KEY),
  }));

  f.post<{ Body: { name: string; layout: TabGroupRow['layout']; color?: GroupColor } }>('/api/groups', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['name', 'layout'],
        properties: { name: NAME, layout: LAYOUT, color: COLOR },
      },
    },
  }, async (req) => {
    const group: TabGroupRow = {
      id: idGen(),
      name: req.body.name.trim() || '그룹',
      layout: req.body.layout,
      sortOrder: store.maxGroupSortOrder() + 1,
      collapsed: false,
      color: req.body.color ?? null,
      closedAt: null,
    };
    store.createGroup(group, now());
    return { group };
  });

  f.patch<{ Params: { id: string }; Body: Partial<Omit<TabGroupRow, 'id'>> }>('/api/groups/:id', {
    schema: {
      body: {
        type: 'object', additionalProperties: false,
        properties: {
          name: NAME, layout: LAYOUT, collapsed: { type: 'boolean' }, sortOrder: { type: 'integer' }, color: NULLABLE_COLOR,
          closedAt: NULLABLE_TIME, // 그룹 닫기 (a time) / 다시 열기 (null)
        },
      },
    },
  }, async (req, reply) => {
    const patch = { ...req.body };
    if (patch.name !== undefined) patch.name = patch.name.trim();
    if (patch.name === '') return reply.code(400).send({ error: 'empty name' });
    if (!store.updateGroup(req.params.id, patch)) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });

  f.delete<{ Params: { id: string } }>('/api/groups/:id', async (req, reply) => {
    if (!sm.deleteGroup(req.params.id)) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });

  f.put<{ Body: { screen: string | null; visible: string[] } }>('/api/groups/view', {
    schema: {
      body: {
        type: 'object', additionalProperties: false, required: ['screen', 'visible'],
        properties: {
          screen: { anyOf: [{ type: 'string', maxLength: 200 }, { type: 'null' }] },
          visible: { type: 'array', maxItems: 8, items: { type: 'string', maxLength: 100 } },
        },
      },
    },
  }, async (req) => {
    view.setVisible(req.body.visible);
    store.setUiState(GROUP_SCREEN_KEY, req.body.screen);
    return { ok: true };
  });

  f.post<{ Body: { moves: { id: string; groupId: string | null; slot: number | null }[] } }>(
    '/api/sessions/group-moves', {
      schema: {
        body: {
          type: 'object', additionalProperties: false, required: ['moves'],
          properties: {
            moves: {
              type: 'array', maxItems: 8,
              items: {
                type: 'object', additionalProperties: false, required: ['id', 'groupId', 'slot'],
                properties: { id: { type: 'string', minLength: 1, maxLength: 100 }, groupId: NULLABLE_ID, slot: SLOT },
              },
            },
          },
        },
      },
    }, async (req) => {
      sm.applyGroupMoves(req.body.moves);
      return { ok: true };
    },
  );
}
