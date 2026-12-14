import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { RedmineClient, markdownToTextile, redmineConfig } from './redmine.js';

/** 가짜 Redmine: 받은 요청을 기록하고 Redmine 과 같은 형식으로 응답 */
async function fakeRedmine(opts: { failStatus?: number } = {}) {
  const calls: Array<{ method: string; url: string; key: string; type: string; body: Buffer }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      calls.push({ method: req.method ?? '', url: req.url ?? '', key: String(req.headers['x-redmine-api-key'] ?? ''), type: String(req.headers['content-type'] ?? ''), body: Buffer.concat(chunks) });
      if (opts.failStatus) { res.writeHead(opts.failStatus, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ errors: ['제목은 비워둘 수 없습니다'] })); return; }
      if (req.url?.startsWith('/uploads.json')) { res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ upload: { token: '7.abc' } })); return; }
      if (req.method === 'POST' && req.url === '/issues.json') { res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ issue: { id: 4321 } })); return; }
      if (req.method === 'PUT') { res.writeHead(204); res.end(); return; }
      res.writeHead(404); res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return { calls, base: `http://127.0.0.1:${port}`, close: () => new Promise((r) => server.close(r)) };
}

describe('Redmine 설정', () => {
  it('주소·키·프로젝트가 모두 있어야 켜진다', () => {
    expect(redmineConfig({})).toBe(null);
    expect(redmineConfig({ REDMINE_URL: 'https://rm.example.com/', REDMINE_API_KEY: 'k' })).toBe(null);
    expect(redmineConfig({ REDMINE_URL: 'ftp://x', REDMINE_API_KEY: 'k', REDMINE_PROJECT_ID: 'qa' })).toBe(null);
    const c = redmineConfig({ REDMINE_URL: 'https://rm.example.com/', REDMINE_API_KEY: 'k', REDMINE_PROJECT_ID: 'qa', REDMINE_TRACKER_ID: '1', REDMINE_DONE_STATUS_ID: 'x', REDMINE_TEXT_FORMAT: 'Textile' })!;
    expect(c.baseUrl).toBe('https://rm.example.com');
    expect(c.trackerId).toBe(1);
    expect(c.doneStatusId).toBe(undefined);
    expect(c.format).toBe('textile');
  });
});

describe('Redmine 호출', () => {
  it('캡처 첨부 → 일감 등록 → 댓글·완료 처리', async () => {
    const rm = await fakeRedmine();
    try {
      const client = new RedmineClient(redmineConfig({ REDMINE_URL: rm.base, REDMINE_API_KEY: 'secret-key', REDMINE_PROJECT_ID: 'qa-bot', REDMINE_TRACKER_ID: '1', REDMINE_DONE_STATUS_ID: '5' })!);
      const up = await client.upload('01 화면.png', new Uint8Array([1, 2, 3]));
      expect(up.token).toBe('7.abc');
      const created = await client.createIssue({ subject: '[QA] MY-0023  닉네임\n변경', markdown: '# 제목\n\n본문', uploads: [up] });
      expect(created.id).toBe(4321);
      expect(created.url).toBe(`${rm.base}/issues/4321`);
      const note = await client.addNote(4321, '재검수 통과', { close: true });
      expect(note.closed).toBe(true);

      expect(rm.calls.length).toBe(3);
      expect(rm.calls[0]!.url).toBe('/uploads.json?filename=01%20%ED%99%94%EB%A9%B4.png');
      expect(rm.calls[0]!.type).toBe('application/octet-stream');
      expect(rm.calls[0]!.body.length).toBe(3);
      for (const c of rm.calls) expect(c.key).toBe('secret-key');
      const issue = JSON.parse(rm.calls[1]!.body.toString()).issue;
      expect(issue.project_id).toBe('qa-bot');
      expect(issue.subject).toBe('[QA] MY-0023 닉네임 변경');
      expect(issue.tracker_id).toBe(1);
      expect(issue.uploads[0].token).toBe('7.abc');
      expect(rm.calls[2]!.method).toBe('PUT');
      expect(rm.calls[2]!.url).toBe('/issues/4321.json');
      expect(JSON.parse(rm.calls[2]!.body.toString()).issue.status_id).toBe(5);
    } finally { await rm.close(); }
  });
  it('완료 상태를 설정하지 않으면 댓글만 남긴다', async () => {
    const rm = await fakeRedmine();
    try {
      const client = new RedmineClient(redmineConfig({ REDMINE_URL: rm.base, REDMINE_API_KEY: 'k', REDMINE_PROJECT_ID: '12' })!);
      expect((await client.addNote(7, '통과', { close: true })).closed).toBe(false);
      expect(JSON.parse(rm.calls[0]!.body.toString()).issue.status_id).toBe(undefined);
      await client.createIssue({ subject: 's', markdown: 'm' });
      expect(JSON.parse(rm.calls[1]!.body.toString()).issue.project_id).toBe(12);
    } finally { await rm.close(); }
  });
  it('오류 응답은 원인을 알려주고 API 키는 드러내지 않는다', async () => {
    const rm = await fakeRedmine({ failStatus: 422 });
    try {
      const client = new RedmineClient(redmineConfig({ REDMINE_URL: rm.base, REDMINE_API_KEY: 'secret-key', REDMINE_PROJECT_ID: 'qa' })!);
      let message = '';
      try { await client.createIssue({ subject: '', markdown: '' }); } catch (e) { message = (e as Error).message; }
      expect(message).toContain('422');
      expect(message).toContain('제목은 비워둘 수 없습니다');
      expect(message).not.toContain('secret-key');
    } finally { await rm.close(); }
  });
});

describe('Markdown → Textile', () => {
  it('티켓에 쓰는 문법을 바꾼다', () => {
    const t = markdownToTextile('# 제목\n\n상태: **신규**\n\n| 항목 | 값 |\n|---|---|\n| 환경 | 스테이징 |\n\n1. 누른다\n- 보여야 함\n> 계속 발생');
    expect(t).toContain('h1. 제목');
    expect(t).toContain('상태: *신규*');
    expect(t).toContain('|항목|값|');
    expect(t).not.toContain('---');
    expect(t).toContain('# 누른다');
    expect(t).toContain('* 보여야 함');
    expect(t).toContain('bq. 계속 발생');
  });
});
