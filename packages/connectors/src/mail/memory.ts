/**
 * In-memory mail and calendar backends: the mock implementation that ships in v0.1. They behave
 * the way a correct real backend must (paging, idempotent writes with a ledger, conflict on a
 * reused key) and are what the connectors are proved against. Nothing here touches a network.
 */
import { canonicalJson, sha256Hex } from "@hades/schemas";
import { ConnectorError } from "../errors";
import type {
  BackendPage,
  CalendarBackend,
  CalendarEvent,
  CalendarInfo,
  MailMessage,
  MailReadBackend,
  MailSendBackend,
  MailSummary,
  NewCalendarEvent,
  OutgoingMail,
} from "./backends";

const cursorOf = (offset: number): string => Buffer.from(String(offset)).toString("base64url");
const offsetOf = (cursor: string | undefined): number => {
  if (!cursor) return 0;
  const n = Number(Buffer.from(cursor, "base64url").toString());
  if (!Number.isInteger(n) || n < 0) throw new ConnectorError("invalid-request");
  return n;
};
function page<T>(all: T[], cursor: string | undefined, limit: number): BackendPage<T> {
  const start = offsetOf(cursor);
  const items = all.slice(start, start + limit);
  return { items, ...(start + limit < all.length ? { next: cursorOf(start + limit) } : {}) };
}

/** A fixed-answer ledger: a key maps to the request that used it and the answer it got. */
class Ledger<T> {
  private readonly seen = new Map<string, { hash: string; answer: T }>();
  /** The first answer for this key and request; `make` runs only the first time. */
  once(key: string, request: unknown, make: () => T): { answer: T; replay: boolean } {
    const hash = sha256Hex(canonicalJson(request));
    const prior = this.seen.get(key);
    if (prior) {
      if (prior.hash !== hash) throw new ConnectorError("conflict");
      return { answer: prior.answer, replay: true };
    }
    const answer = make();
    this.seen.set(key, { hash, answer });
    return { answer, replay: false };
  }
}

export class InMemoryMailbox implements MailReadBackend, MailSendBackend {
  private readonly folders = new Map<string, MailMessage[]>();
  readonly sent: (OutgoingMail & { messageId: string })[] = [];
  private readonly ledger = new Ledger<{ messageId: string }>();
  private n = 0;

  addMessage(m: Omit<MailMessage, "uid"> & { uid?: string }): MailMessage {
    const msg: MailMessage = { ...m, uid: m.uid ?? String(++this.n) };
    const list = this.folders.get(msg.folder) ?? [];
    list.push(msg);
    this.folders.set(msg.folder, list);
    return msg;
  }
  uids(folder: string): string[] {
    return (this.folders.get(folder) ?? []).map((m) => m.uid);
  }

  async listFolders(): Promise<string[]> {
    return [...this.folders.keys()];
  }
  async listMessages(q: { folder: string; cursor?: string; limit: number }) {
    const all = this.folders.get(q.folder);
    if (!all) throw new ConnectorError("not-found");
    const summaries: MailSummary[] = all.map(({ to: _to, text: _text, ...s }) => s);
    return page(summaries, q.cursor, q.limit);
  }
  async getMessage(q: { folder: string; uid: string }): Promise<MailMessage | undefined> {
    return this.folders.get(q.folder)?.find((m) => m.uid === q.uid);
  }
  async send(msg: OutgoingMail, idempotencyKey: string): Promise<{ messageId: string }> {
    const { answer, replay } = this.ledger.once(idempotencyKey, msg, () => ({
      messageId: `<msg-${this.sent.length + 1}@mock.invalid>`,
    }));
    if (!replay) this.sent.push({ ...structuredClone(msg), messageId: answer.messageId });
    return answer;
  }
}

export class InMemoryCalendar implements CalendarBackend {
  private readonly calendars: CalendarInfo[];
  private readonly events = new Map<string, CalendarEvent[]>();
  private readonly ledger = new Ledger<CalendarEvent>();
  /** Events that were created (a replay is not a creation), for assertions. */
  created = 0;
  private n = 0;

  constructor(calendars: CalendarInfo[] = [{ id: "work", name: "Work" }]) {
    this.calendars = calendars;
  }

  seed(e: NewCalendarEvent): CalendarEvent {
    const event: CalendarEvent = { ...structuredClone(e), id: `evt-${++this.n}` };
    this.events.set(e.calendarId, [...(this.events.get(e.calendarId) ?? []), event]);
    return event;
  }
  ids(calendarId: string): string[] {
    return (this.events.get(calendarId) ?? []).map((e) => e.id);
  }

  async listCalendars(): Promise<CalendarInfo[]> {
    return this.calendars;
  }
  async listEvents(q: {
    calendarId: string;
    from: string;
    to: string;
    cursor?: string;
    limit: number;
  }) {
    if (!this.calendars.some((c) => c.id === q.calendarId)) throw new ConnectorError("not-found");
    const from = Date.parse(q.from);
    const to = Date.parse(q.to);
    const inRange = (this.events.get(q.calendarId) ?? [])
      .filter((e) => Date.parse(e.end) > from && Date.parse(e.start) < to)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || a.id.localeCompare(b.id));
    return page(inRange, q.cursor, q.limit);
  }
  async createEvent(event: NewCalendarEvent, idempotencyKey: string): Promise<CalendarEvent> {
    if (!this.calendars.some((c) => c.id === event.calendarId))
      throw new ConnectorError("not-found");
    const { answer, replay } = this.ledger.once(idempotencyKey, event, () => this.seed(event));
    if (!replay) this.created++;
    return answer;
  }
}
