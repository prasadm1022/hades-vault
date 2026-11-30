/**
 * Backend interfaces for mail and calendar: what an IMAP, SMTP or CalDAV client has to offer so
 * the connectors above it can be written, tested and gated without caring which protocol is
 * underneath. Only the in-memory mock implements them today (see `memory.ts` and the README for
 * why a real one does not yet fit behind the egress port).
 */

export interface MailSummary {
  uid: string;
  folder: string;
  from: string;
  subject: string;
  /** ISO 8601. */
  date: string;
  snippet: string;
  seen: boolean;
}
export interface MailMessage extends MailSummary {
  to: string[];
  text: string;
}
export interface OutgoingMail {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
}

export interface BackendPage<T> {
  items: T[];
  next?: string | undefined;
}

/** IMAP-shaped: read only. */
export interface MailReadBackend {
  listFolders(): Promise<string[]>;
  listMessages(q: {
    folder: string;
    cursor?: string;
    limit: number;
  }): Promise<BackendPage<MailSummary>>;
  getMessage(q: { folder: string; uid: string }): Promise<MailMessage | undefined>;
}

/**
 * SMTP-shaped. SMTP itself has no idempotency, so an implementation must keep a durable ledger of
 * keys: the same key and message answers with the first `messageId` and sends nothing; the same key
 * with another message throws `ConnectorError("conflict")`.
 */
export interface MailSendBackend {
  send(msg: OutgoingMail, idempotencyKey: string): Promise<{ messageId: string }>;
}

export interface CalendarInfo {
  id: string;
  name: string;
}
export interface CalendarEvent {
  id: string;
  calendarId: string;
  summary: string;
  start: string;
  end: string;
  attendees: string[];
  location?: string | undefined;
  description?: string | undefined;
}
export type NewCalendarEvent = Omit<CalendarEvent, "id">;

/** CalDAV-shaped. `createEvent` has the same ledger rule as `send`. */
export interface CalendarBackend {
  listCalendars(): Promise<CalendarInfo[]>;
  listEvents(q: {
    calendarId: string;
    from: string;
    to: string;
    cursor?: string;
    limit: number;
  }): Promise<BackendPage<CalendarEvent>>;
  createEvent(event: NewCalendarEvent, idempotencyKey: string): Promise<CalendarEvent>;
}
