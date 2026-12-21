import { statusTimeZone } from './system-status-calendar.js';
import type { FastifyInstance } from 'fastify';
import {
  statusKeys,
  type StatusKey,
  type StatusSummary,
  type StatusDetail,
  type NodeStatusPage
} from '@myagentroam/protocol';
import { protectedManagementAdmin, type SessionLookup } from '../session.js';
import { sendError } from '../http-errors.js';

interface StatusQueries {
  readonly enabled: boolean;
  summary(days: number): Promise<StatusSummary>;
  detail(days: number, key: StatusKey): Promise<StatusDetail>;
  page(days: number, page: number): Promise<NodeStatusPage>;
}

const root = '/api/admin/system-status';
export function registerSystemStatusRoutes(
  app: FastifyInstance,
  database: SessionLookup,
  status?: StatusQueries
) {
  for (const section of ['', '/detail', '/nodes'] as const) {
    app.get<{ Querystring: Record<string, unknown> }>(root + section, async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      if (!protectedManagementAdmin(database, request, reply)) return;
      const { days = '90', page = '1', key } = request.query;
      if (days !== '7' && days !== '30' && days !== '90')
        return sendError(reply, 400, 'REQUEST_INVALID');
      if (!status?.enabled) {
        if (!section)
          return {
            enabled: false,
            historyAvailable: false,
            rows: [],
            incidents: [],
            days: Number(days),
            startDay: '',
            timeZone: statusTimeZone(),
            asOf: Date.now(),
            nodes: 0,
            online: 0,
            reporting: 0
          };
        return sendError(reply, 503, 'INTERNAL_ERROR');
      }
      if (section === '/detail') {
        const selected = statusKeys.find((k) => k === key);
        if (!selected) return sendError(reply, 400, 'REQUEST_INVALID');
        return status.detail(Number(days), selected);
      }
      if (section === '/nodes') {
        if (typeof page !== 'string' || !/^[1-9]\d{0,5}$/u.test(page))
          return sendError(reply, 400, 'REQUEST_INVALID');
        return status.page(Number(days), Number(page));
      }
      return status.summary(Number(days));
    });
  }
}
