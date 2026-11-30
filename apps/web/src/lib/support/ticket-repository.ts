import { randomUUID } from "node:crypto";
import { z } from "zod";
import * as memory from "./ticket-store";
import { SUPPORT_CATEGORIES, SUPPORT_PRIORITIES, SUPPORT_STATUSES } from "./tickets";
import type { SupportCategory, SupportPriority, SupportStatus } from "./tickets";
import type {
  CreateSupportTicketInput, SupportTicket, SupportTicketMutation, SupportTicketMutationResult,
} from "./ticket-store";

export type { SupportTicket, CreateSupportTicketInput, SupportTicketMutation } from "./ticket-store";
export type SupportTicketSummary = Omit<SupportTicket, "accessToken" | "message" | "messages" | "notes">;
export type AdminSupportTicket = Omit<SupportTicket, "accessToken">;
export interface SupportTicketQuery {
  status?: SupportStatus | "all";
  category?: SupportCategory | "all";
  priority?: SupportPriority | "all";
  search?: string;
  page?: number;
  limit?: number;
}
export interface SupportTicketPage {
  tickets: SupportTicketSummary[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
  stats: Record<SupportStatus, number>;
}

export class SupportTicketStoreUnavailableError extends Error {
  constructor() {
    super("Support tickets are temporarily unavailable. Please try again later.");
    this.name = "SupportTicketStoreUnavailableError";
  }
}
export class SupportTicketSearchTooBroadError extends Error {
  constructor() {
    super("Narrow the status, category, or priority filters before searching this many tickets.");
    this.name = "SupportTicketSearchTooBroadError";
  }
}

// Queue pagination reads one bounded page. Substring searches inspect summaries
// with an explicit ceiling, never silently report a partial total.
export const MAX_SUPPORT_SEARCH_CANDIDATES = 5000;
const PREFIX = "jfp:{support:v1}:";
const timestamp = z.iso.datetime().refine(value => new Date(value).toISOString() === value);
const summarySchema = z.object({
  id: z.string().min(1), ticketNumber: z.string().min(1), name: z.string(), email: z.string(),
  subject: z.string(),
  category: z.enum(["billing", "technical", "feedback", "feature", "bug", "account", "other"]),
  priority: z.enum(["low", "normal", "high", "urgent"]),
  status: z.enum(["open", "pending", "resolved", "closed"]),
  createdAt: timestamp, updatedAt: timestamp,
});
const entrySchema = z.object({
  id: z.string().min(1), author: z.enum(["user", "support"]), body: z.string(), createdAt: timestamp,
});
// Redis Lua cjson encodes an empty array as {}. Accept only that empty object.
function arrayFromRedis<T extends z.ZodType>(schema: T) {
  return z.preprocess(value => value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === 0 ? [] : value, z.array(schema).max(memory.MAX_TICKET_ENTRIES));
}
const ticketSchema = summarySchema.extend({
  accessToken: z.string().min(1), message: z.string(),
  messages: arrayFromRedis(entrySchema.extend({ internal: z.boolean().optional() })),
  notes: arrayFromRedis(entrySchema),
});

export function adminSupportTicket(ticket: SupportTicket): AdminSupportTicket {
  return { ...summarize(ticket), message: ticket.message, messages: ticket.messages, notes: ticket.notes };
}
function summarize(ticket: SupportTicket): SupportTicketSummary {
  return summarySchema.parse(ticket);
}
function decodeTicket(value: unknown, expectedNumber: string): SupportTicket | null {
  if (value === null) return null;
  try {
    if (typeof value !== "string") throw new Error("Invalid ticket response");
    const ticket = ticketSchema.parse(JSON.parse(value));
    if (ticket.ticketNumber !== expectedNumber) throw new Error("Ticket identity mismatch");
    return ticket;
  } catch {
    throw new SupportTicketStoreUnavailableError();
  }
}
function normalizeNumber(value: string): string {
  return value.trim().toUpperCase();
}
function ticketKey(number: string): string {
  return PREFIX + "ticket:" + encodeURIComponent(normalizeNumber(number));
}
function indexKey(status = "all", category = "all", priority = "all"): string {
  return PREFIX + "index:" + status + ":" + category + ":" + priority;
}
function mutationIndexes(category: SupportCategory, priority: SupportPriority) {
  return ["all", ...SUPPORT_STATUSES.map(item => item.value)].flatMap(status =>
    ["all", category].flatMap(c => ["all", priority].map(p => indexKey(status, c, p)))
  );
}
function normalizeQuery(query: SupportTicketQuery): Required<SupportTicketQuery> {
  return {
    status: query.status && SUPPORT_STATUSES.some(item => item.value === query.status) ? query.status : "all",
    category: query.category && SUPPORT_CATEGORIES.some(item => item.value === query.category) ? query.category : "all",
    priority: query.priority && SUPPORT_PRIORITIES.some(item => item.value === query.priority) ? query.priority : "all",
    search: query.search?.trim().toLowerCase() ?? "",
    page: Number.isSafeInteger(query.page) ? Math.max(1, Math.min(query.page!, 1_000_000)) : 1,
    limit: Number.isSafeInteger(query.limit) ? Math.max(1, Math.min(query.limit!, 50)) : 20,
  };
}
function searchText(ticket: SupportTicketSummary): string {
  return [ticket.ticketNumber, ticket.email, ticket.name, ticket.subject].join(" ").toLowerCase();
}

const CREATE_SCRIPT = `
for index, key in ipairs(KEYS) do
  local kind = redis.call('TYPE', key).ok
  if kind ~= 'none' and kind ~= (index == 1 and 'hash' or 'zset') then
    return redis.error_reply('Invalid support storage type')
  end
end
if redis.call('EXISTS', KEYS[1]) == 1 then return false end
local score = tonumber(ARGV[4])
if not score then return redis.error_reply('Invalid support timestamp') end
redis.call('HSET', KEYS[1], 'ticket', ARGV[1], 'summary', ARGV[2], 'search', ARGV[3])
for index = 2, #KEYS do redis.call('ZADD', KEYS[index], score, KEYS[1]) end
return ARGV[1]
`;

// Validate records and indexes before the first write: Lua runtime errors do not
// roll back earlier Redis writes. Same-ticket edits serialize in this script.
const MUTATE_SCRIPT = `
local function validTime(value)
  if type(value) ~= 'string' then return false end
  local year, month, day, hour, minute, second = string.match(value,
    '^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)%.%d%d%dZ$')
  if not year then return false end
  year, month, day = tonumber(year), tonumber(month), tonumber(day)
  hour, minute, second = tonumber(hour), tonumber(minute), tonumber(second)
  if month < 1 or month > 12 or hour > 23 or minute > 59 or second > 59 then return false end
  local days = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
  if year % 4 == 0 and (year % 100 ~= 0 or year % 400 == 0) then days[2] = 29 end
  return day >= 1 and day <= days[month]
end
local function nextTimestamp(value)
  local parts = {string.match(value,
    '^(%d%d%d%d)%-(%d%d)%-(%d%d)T(%d%d):(%d%d):(%d%d)%.(%d%d%d)Z$')}
  for index, part in ipairs(parts) do parts[index] = tonumber(part) end
  local year, month = parts[1], parts[2]
  local days = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
  if year % 4 == 0 and (year % 100 ~= 0 or year % 400 == 0) then days[2] = 29 end
  local maximum = {9999, 12, days[month], 23, 59, 59, 999}
  for index = 7, 1, -1 do
    parts[index] = parts[index] + 1
    if parts[index] <= maximum[index] then break end
    if index == 1 then return nil end
    parts[index] = index <= 3 and 1 or 0
  end
  return string.format('%04d-%02d-%02dT%02d:%02d:%02d.%03dZ', unpack(parts))
end
local function validEntries(entries)
  if type(entries) ~= 'table' or #entries > 1000 then return false end
  local count = 0
  for index, entry in pairs(entries) do
    count = count + 1
    if type(index) ~= 'number' or index < 1 or index > #entries or index ~= math.floor(index) or
        type(entry) ~= 'table' or type(entry.id) ~= 'string' or type(entry.body) ~= 'string' or
        (entry.author ~= 'user' and entry.author ~= 'support') or not validTime(entry.createdAt) or
        (entry.internal ~= nil and type(entry.internal) ~= 'boolean') then return false end
  end
  return count == #entries
end
for index, key in ipairs(KEYS) do
  local kind = redis.call('TYPE', key).ok
  if kind ~= 'none' and kind ~= (index == 1 and 'hash' or 'zset') then
    return redis.error_reply('Invalid support storage type')
  end
end
local raw = redis.call('HGET', KEYS[1], 'ticket')
if not raw then return {'not_found'} end
local ticket = cjson.decode(raw)
local input = cjson.decode(ARGV[1])
local validStatuses = {open = true, pending = true, resolved = true, closed = true}
for _, name in ipairs({'id', 'ticketNumber', 'accessToken', 'name', 'email', 'subject', 'message'}) do
  if type(ticket[name]) ~= 'string' then return redis.error_reply('Invalid stored ticket') end
end
if ticket.ticketNumber ~= input.ticketNumber or ticket.category ~= input.category or
    ticket.priority ~= input.priority or not validStatuses[ticket.status] or
    not validTime(ticket.createdAt) or not validTime(ticket.updatedAt) or
    not validEntries(ticket.messages) or not validEntries(ticket.notes) then
  return redis.error_reply('Invalid stored ticket')
end
if input.actor == 'user' and input.accessToken ~= ticket.accessToken then return {'not_found'} end
if input.expectedUpdatedAt and input.expectedUpdatedAt ~= ticket.updatedAt then return {'conflict'} end
if input.actor == 'user' and ticket.status == 'closed' then return {'closed'} end
if (input.reply and #ticket.messages >= 1000) or (input.note and #ticket.notes >= 1000) then return {'limit'} end
local now = ARGV[2]
local nowMs = tonumber(ARGV[3])
local previousScore = tonumber(redis.call('ZSCORE', KEYS[2], KEYS[1]))
if not validTime(now) or not nowMs or not previousScore then return redis.error_reply('Invalid support timestamp') end
if now <= ticket.updatedAt then
  now = nextTimestamp(ticket.updatedAt)
  if not now then return redis.error_reply('Support timestamp overflow') end
end
nowMs = math.max(nowMs, previousScore + 1)
if input.reply then
  table.insert(ticket.messages, {id = input.replyId, author = input.actor, body = input.reply, createdAt = now})
  ticket.status = input.actor == 'support' and 'pending' or 'open'
end
if input.note then
  table.insert(ticket.notes, {id = input.noteId, author = 'support', body = input.note, createdAt = now})
end
if input.actor == 'support' and input.status then ticket.status = input.status end
if not validStatuses[ticket.status] then return redis.error_reply('Invalid ticket status') end
ticket.updatedAt = now
local summary = {}
for _, name in ipairs({'id', 'ticketNumber', 'name', 'email', 'subject', 'category', 'priority', 'status', 'createdAt', 'updatedAt'}) do
  summary[name] = ticket[name]
end
local encoded = cjson.encode(ticket)
local encodedSummary = cjson.encode(summary)
redis.call('HSET', KEYS[1], 'ticket', encoded, 'summary', encodedSummary)
local statusOffset = ({open = 1, pending = 2, resolved = 3, closed = 4})[ticket.status]
for index = 2, #KEYS do
  if index <= 5 or (index >= 2 + statusOffset * 4 and index <= 5 + statusOffset * 4) then
    redis.call('ZADD', KEYS[index], nowMs, KEYS[1])
  else
    redis.call('ZREM', KEYS[index], KEYS[1])
  end
end
return {'updated', encoded}
`;

const LIST_SCRIPT = `
for _, key in ipairs(KEYS) do
  local kind = redis.call('TYPE', key).ok
  if kind ~= 'none' and kind ~= 'zset' then return redis.error_reply('Invalid support index') end
end
local input = cjson.decode(ARGV[1])
local count = redis.call('ZCARD', KEYS[1])
if input.search ~= '' and count > tonumber(ARGV[2]) then return {'search_too_broad'} end
local first = (input.page - 1) * input.limit
local stats = {open = 0, pending = 0, resolved = 0, closed = 0}
local tickets = {}
local total = count
local keys
if input.search ~= '' then
  keys = redis.call('ZREVRANGE', KEYS[1], 0, -1)
  total = 0
else
  keys = redis.call('ZREVRANGE', KEYS[1], first, first + input.limit - 1)
  for index, status in ipairs({'open', 'pending', 'resolved', 'closed'}) do
    if input.status == 'all' or input.status == status then
      stats[status] = redis.call('ZCARD', KEYS[index + 1])
    end
  end
end
for _, key in ipairs(keys) do
  if string.sub(key, 1, #ARGV[3]) ~= ARGV[3] or redis.call('TYPE', key).ok ~= 'hash' then
    return redis.error_reply('Invalid support ticket index entry')
  end
  local raw = redis.call('HGET', key, 'summary')
  local search = redis.call('HGET', key, 'search')
  if not raw or not search then return redis.error_reply('Missing ticket summary') end
  local matches = input.search == '' or string.find(search, input.search, 1, true)
  if matches then
    local summary = cjson.decode(raw)
    if type(summary) ~= 'table' or stats[summary.status] == nil then return redis.error_reply('Invalid ticket summary') end
    if input.search ~= '' then
      if total >= first and total < first + input.limit then table.insert(tickets, raw) end
      total = total + 1
      stats[summary.status] = stats[summary.status] + 1
    else
      table.insert(tickets, raw)
    end
  end
end
return {total, cjson.encode(stats), tickets}
`;

interface SupportTicketRepository {
  create(input: CreateSupportTicketInput): Promise<SupportTicket>;
  get(ticketNumber: string): Promise<SupportTicket | null>;
  mutate(input: SupportTicketMutation): Promise<SupportTicketMutationResult>;
  list(query?: SupportTicketQuery): Promise<SupportTicketPage>;
}

export function createSupportTicketRepository(config: { url?: string; token?: string } = {
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
}): SupportTicketRepository {
  if (config.url === undefined && config.token === undefined && process.env.NODE_ENV !== "production") {
    return {
      create: async input => structuredClone(memory.createSupportTicket(input)),
      get: async number => structuredClone(memory.getSupportTicket(number)),
      mutate: async input => memory.mutateSupportTicket(input),
      list: async (query = {}) => {
        const normalized = normalizeQuery(query);
        const candidates = memory.listSupportTickets({ ...normalized, search: "", limit: memory.MAX_TICKETS_IN_MEMORY });
        if (normalized.search && candidates.length > MAX_SUPPORT_SEARCH_CANDIDATES) throw new SupportTicketSearchTooBroadError();
        const matching = candidates.filter(ticket => !normalized.search || searchText(ticket).includes(normalized.search));
        const stats = { open: 0, pending: 0, resolved: 0, closed: 0 };
        for (const ticket of matching) stats[ticket.status]++;
        const first = (normalized.page - 1) * normalized.limit;
        return {
          tickets: matching.slice(first, first + normalized.limit).map(summarize), stats,
          pagination: { page: normalized.page, limit: normalized.limit, total: matching.length,
            totalPages: Math.ceil(matching.length / normalized.limit) },
        };
      },
    };
  }

  async function command(args: Array<string | number>): Promise<unknown> {
    let url: URL;
    try {
      if (!config.url || !config.token) throw new Error("Missing Redis configuration");
      url = new URL(config.url);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Unsafe Redis URL");
    } catch {
      throw new SupportTicketStoreUnavailableError();
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new SupportTicketStoreUnavailableError()); }, 2000);
      });
      return await Promise.race([deadline, (async () => {
        const response = await fetch(url.href.replace(/\/$/, ""), {
          method: "POST", headers: { Authorization: "Bearer " + config.token, "Content-Type": "application/json" },
          body: JSON.stringify(args), cache: "no-store", redirect: "error", signal: controller.signal,
        });
        if (!response.ok) throw new SupportTicketStoreUnavailableError();
        const text = await response.text();
        if (text.length > 8 * 1024 * 1024) throw new SupportTicketStoreUnavailableError();
        const result: unknown = JSON.parse(text);
        if (!result || typeof result !== "object" || !("result" in result) || "error" in result) throw new SupportTicketStoreUnavailableError();
        return result.result;
      })()]);
    } catch {
      throw new SupportTicketStoreUnavailableError();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const repository: SupportTicketRepository = {
    async create(input) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const now = new Date().toISOString();
        const number = "SUP-" + now.slice(0, 10).replace(/-/g, "") + "-" + randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
        const ticket: SupportTicket = {
          id: randomUUID(), ticketNumber: number, accessToken: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""),
          name: input.name.trim(), email: input.email.trim().toLowerCase(), subject: input.subject.trim(),
          message: input.message.trim(), category: input.category, priority: input.priority, status: input.status ?? "open",
          createdAt: now, updatedAt: now,
          messages: [{ id: randomUUID(), author: "user", body: input.message.trim(), createdAt: now }],
          notes: input.reviewNote ? [{ id: randomUUID(), author: "support", body: input.reviewNote, createdAt: now }] : [],
        };
        const summary = summarize(ticket);
        const keys = [ticketKey(number), ...["all", ticket.status].flatMap(status =>
          ["all", ticket.category].flatMap(category => ["all", ticket.priority].map(priority => indexKey(status, category, priority))))];
        const result = await command(["EVAL", CREATE_SCRIPT, keys.length, ...keys,
          JSON.stringify(ticket), JSON.stringify(summary), searchText(summary), Date.parse(now)]);
        // A collision is the only unambiguous failure safe to retry.
        if (result === null) continue;
        const saved = decodeTicket(result, number);
        if (!saved || saved.id !== ticket.id || saved.accessToken !== ticket.accessToken) throw new SupportTicketStoreUnavailableError();
        return saved;
      }
      throw new SupportTicketStoreUnavailableError();
    },
    async get(number) {
      return decodeTicket(await command(["HGET", ticketKey(number), "ticket"]), normalizeNumber(number));
    },
    async mutate(input) {
      const ticket = await repository.get(input.ticketNumber);
      if (!ticket) return { outcome: "not_found" };
      const keys = [ticketKey(ticket.ticketNumber), ...mutationIndexes(ticket.category, ticket.priority)];
      const result = await command(["EVAL", MUTATE_SCRIPT, keys.length, ...keys, JSON.stringify({
        ...input, ticketNumber: ticket.ticketNumber, category: ticket.category, priority: ticket.priority,
        replyId: randomUUID(), noteId: randomUUID(),
      }), new Date().toISOString(), Date.now()]);
      if (!Array.isArray(result)) throw new SupportTicketStoreUnavailableError();
      const outcome = result[0];
      if (outcome === "updated" && result.length === 2) {
        const updated = decodeTicket(result[1], ticket.ticketNumber);
        if (!updated) throw new SupportTicketStoreUnavailableError();
        return { outcome, ticket: updated };
      }
      if (result.length === 1 && ["not_found", "conflict", "closed", "limit"].includes(outcome)) {
        return { outcome: outcome as "not_found" | "conflict" | "closed" | "limit" };
      }
      throw new SupportTicketStoreUnavailableError();
    },
    async list(query = {}) {
      const normalized = normalizeQuery(query);
      const keys = [indexKey(normalized.status, normalized.category, normalized.priority),
        ...SUPPORT_STATUSES.map(item => indexKey(item.value, normalized.category, normalized.priority))];
      const result = await command(["EVAL", LIST_SCRIPT, keys.length, ...keys,
        JSON.stringify(normalized), MAX_SUPPORT_SEARCH_CANDIDATES, PREFIX + "ticket:"]);
      if (Array.isArray(result) && result.length === 1 && result[0] === "search_too_broad") throw new SupportTicketSearchTooBroadError();
      try {
        if (!Array.isArray(result) || result.length !== 3 || !Number.isSafeInteger(result[0]) || result[0] < 0 ||
            typeof result[1] !== "string" || !Array.isArray(result[2]) || result[2].length > normalized.limit) throw new Error("Invalid support page");
        const total = result[0] as number;
        const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
        const stats = z.object({ open: count, pending: count, resolved: count, closed: count }).parse(JSON.parse(result[1]));
        if (Object.values(stats).reduce((sum, value) => sum + value, 0) !== total) throw new Error("Invalid support counts");
        const tickets = result[2].map(value => {
          if (typeof value !== "string") throw new Error("Invalid ticket summary");
          return summarySchema.parse(JSON.parse(value));
        });
        return { tickets, stats, pagination: { page: normalized.page, limit: normalized.limit, total, totalPages: Math.ceil(total / normalized.limit) } };
      } catch {
        throw new SupportTicketStoreUnavailableError();
      }
    },
  };
  return repository;
}
