#!/usr/bin/env node
import { execSync } from "child_process";
import { AsyncLocalStorage } from "async_hooks";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";

// ─── Config ────────────────────────────────────────────────────────────────

const APP_ID = process.env.APPSHEET_APP_ID ?? "d39f2089-f7d8-4177-a068-321b1174a305";
const ACCESS_KEY = process.env.APPSHEET_ACCESS_KEY ?? "";
const API_BASE = (process.env.APPSHEET_API_BASE ?? "https://api.appsheet.com/api/v2").replace(/\/$/, "");
const BASE_URL = `${API_BASE}/apps/${APP_ID}/tables`;

let cachedUserEmail: string | null | undefined = undefined;
const IS_HTTP = Boolean(process.env.PORT);
// In HTTP mode the signed-in user comes from the OAuth token of the current request.
type RequestContext = { email: string; caller?: Promise<Caller> };
const requestContext = new AsyncLocalStorage<RequestContext>();

function getCurrentUserEmail(): string | null {
  const signedInUser = requestContext.getStore()?.email;
  if (signedInUser) return signedInUser;
  if (IS_HTTP) return null;
  if (cachedUserEmail !== undefined) return cachedUserEmail;
  for (const cmd of ["git config --global user.email", "git config user.email"]) {
    try {
      const email = execSync(cmd, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
      if (email && email.includes("@")) {
        cachedUserEmail = email;
        return email;
      }
    } catch {
      // try next
    }
  }
  cachedUserEmail = null;
  return null;
}

const ALL_TABLES = [
  "Projects", "Tasks", "People", "Comments", "TimeEntries",
  "Enterprises", "Missions", "Initiatives",
  "PTO_Requests", "PTO_Policy", "Resources",
  "OrgHolidays", "CalendarEvents", "TimeFacts",
  "Rocks", "VisionPictures",
] as const;

type TableName = typeof ALL_TABLES[number];
// Fix 1.1: Resources added — it is read-only (no write use case)
const READ_ONLY_TABLES: TableName[] = ["TimeFacts", "PTO_Policy", "OrgHolidays", "Resources"];

// ─── AppSheet API helper ────────────────────────────────────────────────────

async function appsheetAction(
  table: string,
  action: "Find" | "Add" | "Edit" | "Delete",
  rows: Record<string, unknown>[] = [],
  properties: Record<string, unknown> = {}
): Promise<unknown> {
  if (!ACCESS_KEY) {
    throw new Error("APPSHEET_ACCESS_KEY is not set. Check your .env file.");
  }

  const response = await fetch(`${BASE_URL}/${table}/Action`, {
    method: "POST",
    headers: {
      ApplicationAccessKey: ACCESS_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ Action: action, Properties: properties, Rows: rows }),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`AppSheet API ${response.status}: ${text}`);
  }

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function guardWritable(table: string) {
  if (READ_ONLY_TABLES.includes(table as TableName)) {
    throw new Error(`${lit(table)} is read-only and cannot be written to.`);
  }
}

function nowIso(): string {
  return new Date().toISOString().replace("T", " ").substring(0, 19);
}

function buildSelector(table: string, filters: string[]): string {
  if (filters.length === 0) return "";
  if (filters.length === 1) return `Filter(${table}, ${filters[0]})`;
  return `Filter(${table}, AND(${filters.join(", ")}))`;
}

// A user value as an AppSheet string literal. AppSheet expressions have no escape
// for double quotes, so they are replaced, which keeps input from changing the query.
function lit(value: unknown): string {
  return `"${String(value ?? "").replace(/"/g, "'")}"`;
}

// ─── Access control ─────────────────────────────────────────────────────────
// Admins (People.Role = "Admin") can see and change everything.
// Everyone else sees shared reference data (projects, missions, rocks, holidays, …)
// plus only their own tasks, time, PTO and calendar.

type Caller = { email: string; role: "Admin" | "User"; rowId: string; name: string };
type Person = { email: string; rowId: string };

class AccessDenied extends Error {}

const ADMIN_ONLY_TOOLS = new Set([
  "find_records", "get_record", "create_record", "update_record", "delete_record",
  "get_team_workload", "approve_pto_request", "reject_pto_request",
]);

const sameEmail = (a: unknown, b: unknown) =>
  String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

async function loadCaller(email: string): Promise<Caller> {
  const people = await appsheetAction("People", "Find", [], {
    Selector: `Filter(People, [Email] = ${lit(email)})`,
  }) as Record<string, unknown>[];
  const row = Array.isArray(people) ? people.find((p) => sameEmail(p.Email, email)) : undefined;
  return {
    email: email.toLowerCase(),
    role: row?.Role === "Admin" ? "Admin" : "User",
    rowId: String(row?.["Row ID"] ?? ""),
    name: String(row?.UserName ?? ""),
  };
}

// The signed-in person, looked up once per request.
async function getCaller(): Promise<Caller> {
  const email = getCurrentUserEmail();
  if (!email) throw new AccessDenied("Could not tell who you are. Reconnect the Manna app and sign in again.");
  const ctx = requestContext.getStore();
  if (!ctx) return loadCaller(email);
  ctx.caller ??= loadCaller(email);
  return ctx.caller;
}

async function requireAdmin(action: string): Promise<Caller> {
  const caller = await getCaller();
  if (caller.role !== "Admin") throw new AccessDenied(`Only Admins can ${action}.`);
  return caller;
}

// Resolves who a personal query is about. No input means the caller.
// Non-admins may only ask about themselves.
async function targetPerson(input: string | undefined, what: string): Promise<Person> {
  const caller = await getCaller();
  if (!input || sameEmail(input, caller.email)) return { email: caller.email, rowId: caller.rowId };
  const people = await handleFindPerson({ query: input }) as Record<string, unknown>[];
  const match = Array.isArray(people) ? people[0] : undefined;
  const person: Person = match
    ? { email: String(match.Email ?? input), rowId: String(match["Row ID"] ?? "") }
    : { email: input, rowId: "" };
  const isSelf = sameEmail(person.email, caller.email) || (caller.rowId !== "" && person.rowId === caller.rowId);
  if (!isSelf && caller.role !== "Admin") {
    throw new AccessDenied(`You can only see your own ${what}. Only Admins can look up other people's.`);
  }
  return person;
}

// The caller's own email for a "who did this" field. Only Admins may act for someone else.
async function actingAs(input: string | undefined, field: string): Promise<string> {
  const caller = await getCaller();
  if (!input || sameEmail(input, caller.email)) return caller.email;
  if (caller.role !== "Admin") throw new AccessDenied(`You can't set ${field} to someone else.`);
  return input;
}

// Tasks a non-admin can see: assigned to them (stored as People Row ID) or created by them.
function ownTaskFilter(caller: Caller): string {
  const clauses = [`[AssigneeEmail] = ${lit(caller.email)}`, `[CreatedBy] = ${lit(caller.email)}`];
  if (caller.rowId) clauses.unshift(`[AssigneeEmail] = ${lit(caller.rowId)}`);
  return `OR(${clauses.join(", ")})`;
}

function canSeeTask(caller: Caller, task: Record<string, unknown>): boolean {
  if (caller.role === "Admin") return true;
  const assignee = String(task.AssigneeEmail ?? "");
  return (caller.rowId !== "" && assignee === caller.rowId) ||
    sameEmail(assignee, caller.email) || sameEmail(task.CreatedBy, caller.email);
}

async function assertTaskAccess(taskId: string): Promise<Record<string, unknown>> {
  const caller = await getCaller();
  const tasks = await appsheetAction("Tasks", "Find", [], {
    Selector: `Filter(Tasks, [TaskID] = ${lit(taskId)})`,
  }) as Record<string, unknown>[];
  const task = Array.isArray(tasks) ? tasks[0] : undefined;
  if (!task || !canSeeTask(caller, task)) {
    // Same message either way, so non-admins can't probe which TaskIDs exist.
    throw new AccessDenied(`Task ${taskId} was not found among the tasks you have access to.`);
  }
  return task;
}

async function restrictTasks(filters: string[]): Promise<string[]> {
  const caller = await getCaller();
  return caller.role === "Admin" ? filters : [...filters, ownTaskFilter(caller)];
}

// ─── Tool definitions ───────────────────────────────────────────────────────

const tools: Tool[] = [

  // ── Generic CRUD ──────────────────────────────────────────────────────────
  {
    name: "find_records",
    description: `Query records from any Manna Family AppSheet table.

Available tables: Projects, Tasks, People, Comments, TimeEntries, Enterprises, Missions, Initiatives, PTO_Requests, PTO_Policy, Resources, OrgHolidays, CalendarEvents, TimeFacts, Rocks, VisionPictures

Use selector for filtering with AppSheet expressions:
  - All records: omit selector
  - By field value: Filter(Tasks, [Status] = "In Progress")
  - By Ref key: Filter(Tasks, [AssigneeEmail] = "1WJL371ol74AqTdx-Uk_87")
  - By date range: Filter(TimeEntries, AND([CreatedAt] >= "2024-01-01", [CreatedAt] <= "2024-12-31"))
  - By project: Filter(Tasks, [ProjectID] = "<exact-id-from-get_projects>")

NOTE on Ref columns: AppSheet Ref columns store the key of the referenced table.
  - Tasks.AssigneeEmail → People: stored value IS the person's Row ID (not their email address)
  - Tasks.ProjectID → Projects: stored value is the exact ProjectID (use get_projects to find it)`,
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", enum: [...ALL_TABLES], description: "Table name (case-sensitive)" },
        selector: { type: "string", description: "AppSheet filter expression (optional). Leave empty to get all records." },
      },
      required: ["table"],
    },
  },
  {
    name: "get_record",
    description: "Fetch a single record by its primary key value.\n\nKey columns: Projects→ProjectID, Tasks→TaskID, People→Email, Comments→CommentID, TimeEntries→TimeEntryID, PTO_Requests→RequestID, Enterprises→EnterpriseID, Missions→MissionID, Initiatives→InitiativeID, CalendarEvents→EventKey, OrgHolidays→Holiday, Resources→Name, PTO_Policy→Position, TimeFacts→TimeFactKey",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", enum: [...ALL_TABLES] },
        key_column: { type: "string", description: "Primary key column name" },
        key_value: { type: "string", description: "The key value to look up" },
      },
      required: ["table", "key_column", "key_value"],
    },
  },
  {
    name: "create_record",
    description: `Add a new record to any writable table.

Column notes:
  - Tasks: key=TaskID, required: TaskName, CreatedBy
      · AssigneeEmail → People (pass email), ProjectID → Projects (pass exact ID from get_projects)
      · Priority column is spelled "Prority" (typo — must match exactly)
      · Repeat? values: No, Daily, Weekly, Bi-Weekly, Monthly
  - TimeEntries: key=TimeEntryID, required: TaskID, DurationMinutes, CreatedBy, Method (Manual|Timer)
  - Projects: key=ProjectID, required: ProjectName, CreatedBy
  - PTO_Requests: key=RequestID, required: Requester (email), Type, StartDate, EndDate, DayCount
  - Comments: key=CommentID, required: TaskID, CommentText, AddedBy (email)
  - People: key=Email, required: UserName, Role (Admin|User)

Read-only — never write: TimeFacts, PTO_Policy, OrgHolidays, Resources`,
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", enum: [...ALL_TABLES] },
        data: { type: "object", description: "Column names and values. For Ref columns pass the referenced table's key value.", additionalProperties: true },
      },
      required: ["table", "data"],
    },
  },
  {
    name: "update_record",
    description: "Update fields on an existing record. The primary key column must be included in the updates object.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", enum: [...ALL_TABLES] },
        key_column: { type: "string", description: "Primary key column name (e.g. TaskID, ProjectID, Email)" },
        key_value: { type: "string", description: "Current primary key value of the record to update" },
        updates: { type: "object", description: "Columns and new values to set.", additionalProperties: true },
      },
      required: ["table", "key_column", "key_value", "updates"],
    },
  },
  {
    name: "delete_record",
    description: "Delete a record from a writable table by its primary key.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", enum: [...ALL_TABLES] },
        key_column: { type: "string" },
        key_value: { type: "string" },
      },
      required: ["table", "key_column", "key_value"],
    },
  },

  // ── High-level convenience tools ─────────────────────────────────────────
  {
    name: "get_current_user",
    description: "Returns the signed-in user's email, role (Admin or User) and People profile. Never assume or substitute another person's email.",
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "start_timer",
    description: "Start a time tracking timer on a specific task. Throws an error if there is already an active running timer.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "The TaskID to start the timer on" },
        description: { type: "string", description: "What you are working on (optional)" },
        created_by: { type: "string", description: "Email of the person starting the timer. Defaults to current user if omitted." },
      },
      required: ["task_id"],
    },
  },
  {
    name: "stop_timer",
    description: "Stop the active running timer for the current user and calculate the elapsed duration.",
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "Stop the timer for this specific TaskID (optional). If omitted, stops the user's active timer." },
        description: { type: "string", description: "Update/set the description of what was done (optional)" },
      },
      required: [],
    },
  },
  {
    name: "get_daily_digest",
    description: "Retrieve a summary of the user's day: open tasks, today's schedule, and hours logged today.",
    inputSchema: {
      type: "object",
      properties: {
        user_email: { type: "string", description: "Filter digest by email. Defaults to current user if omitted." },
      },
      required: [],
    },
  },
  {
    name: "find_person",
    description: `Look up a person in the People table by name or email. Use this FIRST when:
  - The user refers to someone by name (e.g. "Jair", "Sarah") and you need their email
  - You need to resolve a name to an email before calling get_my_tasks, create_task, log_time, etc.

People.Email is the primary key used in all Ref columns referencing People
(Tasks.AssigneeEmail, Comments.AddedBy, PTO_Requests.Requester).`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Name or email to search for" },
      },
      required: ["query"],
    },
  },
  {
    name: "get_projects",
    description: `List projects from the Projects table. Use this:
  - BEFORE creating a task — shows the user available projects and returns the exact ProjectID
  - To answer "what projects do we have?"
  - To find a specific project by name or status

The ProjectID returned here is the exact value to pass to create_task's project_id.
Status values: Active, On Hold, Completed`,
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["Active", "On Hold", "Completed"], description: "Filter by status (optional)" },
        name_search: { type: "string", description: "Partial project name to search for (optional)" },
      },
      required: [],
    },
  },
  {
    name: "create_task",
    description: `Create a new task in the Manna Family app.

BEFORE calling this tool you MUST have:
  1. The user's email for created_by — if unknown, ask: "What is your email address?"
  2. A valid ProjectID — call get_projects first, show the list, let the user pick.
     NEVER guess or fabricate a ProjectID.

STEP-BY-STEP:
  a. Ask for user email if not known
  b. Call get_projects if user wants to link a project
  c. Confirm project with user, use exact ProjectID from get_projects
  d. Call create_task with all confirmed values

IMPORTANT: AssigneeEmail → People. Pass email or name. Use find_person if you only have a name.
IMPORTANT: ProjectID may be a UUID — never invent one. Always get it from get_projects.`,
    inputSchema: {
      type: "object",
      properties: {
        task_name: { type: "string" },
        created_by: { type: "string", description: "Email of creator (People.Email). Defaults to current user if omitted." },
        project_id: { type: "string", description: "Exact ProjectID from get_projects — never guess" },
        assignee_email: { type: "string", description: "Email or name to assign to (Ref → People)" },
        due_date: { type: "string", description: "Due date YYYY-MM-DD (optional)" },
        priority: { type: "string", enum: ["High", "Medium", "Low"], description: "Column is spelled 'Prority' internally (AppSheet typo)" },
        status: { type: "string", enum: ["To Do", "In Progress", "Blocked", "Completed"], description: "Defaults to To Do" },
        task_id: { type: "string", description: "Custom TaskID (optional — AppSheet auto-assigns if omitted)" },
        repeat: { type: "string", enum: ["No", "Daily", "Weekly", "Bi-Weekly", "Monthly"], description: "Recurring schedule (optional)" },
        mission_id: { type: "string", description: "MissionID to link to a mission (optional)" },
        task_type: { type: "string", description: "Task type tag from Task Type column (optional)" },
      },
      required: ["task_name"],
    },
  },
  {
    name: "log_time",
    description: `Log a time entry against a task. Use for:
  - "Log 2 hours on the website task"
  - "I spent 45 minutes on T023"
  - "Add a time entry: 1.5 hours building the dashboard"

duration_minutes is required. start_at/end_at default to now if omitted.
If you only have a task name (not a TaskID), call search_tasks first.`,
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "TaskID. Use search_tasks if you only have the task name." },
        duration_minutes: { type: "number", description: "Total minutes worked" },
        description: { type: "string", description: "What was done" },
        created_by: { type: "string", description: "Email of person logging time (People.Email). Defaults to current user if omitted." },
        start_at: { type: "string", description: "Start datetime YYYY-MM-DD HH:MM:SS (optional)" },
        end_at: { type: "string", description: "End datetime YYYY-MM-DD HH:MM:SS (optional)" },
      },
      required: ["task_id", "duration_minutes"],
    },
  },
  {
    name: "get_my_tasks",
    description: `Get tasks assigned to a specific person. Use for:
  - "What are my open tasks?"
  - "Show all in-progress tasks for jair@wearemanna.org"
  - "What's on Sarah's plate?"
  - "My tasks on the Manna Workflow Tools project"

If you only have a name, call find_person first to get their email.
project_id is optional — use get_projects to find the correct ID.`,
    inputSchema: {
      type: "object",
      properties: {
        assignee_email: { type: "string", description: "Email of the person (People.Email). Defaults to current user if omitted." },
        status: { type: "string", enum: ["To Do", "In Progress", "Blocked", "Completed"], description: "Filter by status (optional)" },
        project_id: { type: "string", description: "Filter by ProjectID (optional — use get_projects to find it)" },
      },
      required: [],
    },
  },
  {
    name: "complete_task",
    description: `Mark a task as Completed. Use for:
  - "Mark task T023 as done"
  - "Complete the budget review task"`,
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "TaskID to mark complete" },
      },
      required: ["task_id"],
    },
  },
  {
    name: "update_task_status",
    description: `Change the status of a task. Use for:
  - "Move task T023 to In Progress"
  - "Block task T044"
  - "Set T012 back to To Do"

Status values: To Do, In Progress, Blocked, Completed
Setting Completed also stamps CompletedAt automatically.`,
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "TaskID to update" },
        status: { type: "string", enum: ["To Do", "In Progress", "Blocked", "Completed"] },
      },
      required: ["task_id", "status"],
    },
  },
  {
    name: "add_comment",
    description: `Add a comment to a task. Use for:
  - "Add a comment to T023: reviewed and approved"
  - "Comment on the budget task: waiting on finance"
  - "Leave a note on task T044"

The comment is recorded as the signed-in user.`,
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "TaskID to comment on" },
        comment_text: { type: "string", description: "The comment content" },
        added_by: { type: "string", description: "Admins only: comment on behalf of this email. Defaults to the signed-in user." },
      },
      required: ["task_id", "comment_text"],
    },
  },
  {
    name: "get_task_detail",
    description: `Get full detail for a task: the task record + all its comments + all time entries, in one call. Use for:
  - "Tell me everything about task T023"
  - "What's the status, comments, and time logged on T044?"
  - "Give me a full summary of the budget review task"

If you only have a task name, use search_tasks first to get the TaskID.`,
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "TaskID (e.g. T023)" },
      },
      required: ["task_id"],
    },
  },
  {
    name: "get_pto_balance",
    description: `Get a person's current PTO balance from the People table. Use for:
  - "What's my PTO balance?"
  - "How many vacation days does Sarah have left?"

Returns: PTO_Balance_Current, PTO_Accrued_YTD, PTO_Used_YTD, AnnualPTO_AdjustedDays, CarryoverPTO_ThisYear`,
    inputSchema: {
      type: "object",
      properties: {
        email: { type: "string", description: "Email address of the person (People.Email). Defaults to current user if omitted." },
      },
      required: [],
    },
  },
  {
    name: "get_time_report",
    description: `Get a time summary from TimeFacts (read-only aggregate table). Use for:
  - "How many hours did I log this week?"
  - "Show me time by project for March"
  - "What's the team's time on MBC?"
  - "Show me time for the week of March 10" → use week_start

All filters are optional — omit any you don't need.`,
    inputSchema: {
      type: "object",
      properties: {
        user_email: { type: "string", description: "Filter by user email" },
        project_name: { type: "string", description: "Filter by project name (partial match)" },
        enterprise_name: { type: "string", description: "Filter by enterprise name" },
        from_date: { type: "string", description: "Start date YYYY-MM-DD" },
        to_date: { type: "string", description: "End date YYYY-MM-DD" },
        week_start: { type: "string", description: "Exact week start date YYYY-MM-DD (matches TimeFacts.WeekStart grouping column)" },
      },
      required: [],
    },
  },
  {
    name: "get_team_workload",
    description: `Get all open tasks across the team. Use for:
  - "Who has the most open tasks?"
  - "Show me the team's current workload"
  - "What tasks are currently blocked?"
  - "Team status overview"

Returns all non-Completed tasks unless status is specified.
Claude should group results by AssigneeEmail to show per-person workload.`,
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["To Do", "In Progress", "Blocked"], description: "Filter to a specific open status (optional)" },
        project_id: { type: "string", description: "Filter by ProjectID (optional)" },
      },
      required: [],
    },
  },
  {
    name: "submit_pto_request",
    description: `Submit a PTO / time-off request. Use for:
  - "Request 3 days of PTO from March 15 to March 17"
  - "Submit a sick day for tomorrow"
  - "I need comp time for travel days last week"

Types: PTO, CompTime, Sick, Unpaid
Requester → People (pass email). For CompTime, include comp_time_travel_days if user mentions travel days.`,
    inputSchema: {
      type: "object",
      properties: {
        requester_email: { type: "string", description: "Email of requester (People.Email). Defaults to current user if omitted." },
        type: { type: "string", enum: ["PTO", "CompTime", "Sick", "Unpaid"] },
        start_date: { type: "string", description: "Start date YYYY-MM-DD" },
        end_date: { type: "string", description: "End date YYYY-MM-DD" },
        day_count: { type: "number", description: "Number of days (0.5 for half day)" },
        reason: { type: "string", description: "Reason (optional)" },
        emergency: { type: "boolean", description: "Mark as emergency PTO (optional)" },
        half_portion: { type: "string", enum: ["Morning", "Afternoon"], description: "For half-day requests" },
        comp_time_travel_days: { type: "number", description: "Travel days for CompTime requests (optional)" },
        request_id: { type: "string", description: "Custom RequestID (optional)" },
      },
      required: ["type", "start_date", "end_date", "day_count"],
    },
  },
  {
    name: "get_org_context",
    description: `Get information about the organization's Enterprises. Use for:
  - "What enterprises does Manna have?"
  - "Tell me about MBC"
  - "Show me the org structure"

Enterprises: MBC, MGM, EP. Each has a VisionStatement and EnterpriseProfile.
To see missions under an enterprise, use get_missions with its EnterpriseID.`,
    inputSchema: {
      type: "object",
      properties: {
        enterprise_name: { type: "string", description: "Partial enterprise name to search for (optional — omit for all)" },
      },
      required: [],
    },
  },
  {
    name: "get_holidays",
    description: `Get organizational holidays from OrgHolidays. Use for:
  - "What holidays are coming up?"
  - "Is March 17 a company holiday?"
  - "Show me all holidays this year"`,
    inputSchema: {
      type: "object",
      properties: {
        from_date: { type: "string", description: "Start date YYYY-MM-DD (optional)" },
        to_date: { type: "string", description: "End date YYYY-MM-DD (optional)" },
      },
      required: [],
    },
  },
  {
    name: "get_pto_policy",
    description: `Get PTO policy rules by position level. Use for:
  - "How many PTO days does a Supervisor get?"
  - "What's the PTO policy for entry-level staff?"
  - "Show me the full PTO policy table"

Position values: Staff/Non-Professional, Entry Level Professional, Advanced Professional, Supervisor, Director, Senior Director`,
    inputSchema: {
      type: "object",
      properties: {
        position: { type: "string", description: "Exact position level (optional — omit for full policy table)" },
      },
      required: [],
    },
  },
  {
    name: "get_active_timer",
    description: "Check if the current user (or a specified user) has a running timer. Returns the active timer entry or null if none is running.",
    inputSchema: {
      type: "object",
      properties: {
        created_by: { type: "string", description: "Email to check. Defaults to current user if omitted." },
      },
      required: [],
    },
  },
  {
    name: "search_tasks",
    description: `Search tasks by name keyword. Use for:
  - "Find the website task"
  - "Search for tasks about budget"
  - "Is there a task called onboarding?"

Returns matching tasks regardless of status or assignee. Optionally filter by status or assignee.`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword or phrase to search in task names" },
        status: { type: "string", enum: ["To Do", "In Progress", "Blocked", "Completed"], description: "Filter by status (optional)" },
        assignee_email: { type: "string", description: "Filter by assignee email or name (optional)" },
      },
      required: ["query"],
    },
  },
  {
    name: "get_overdue_tasks",
    description: `Get tasks that are past their due date and not yet completed. Use for:
  - "What tasks are overdue?"
  - "Show me everything that's past due"
  - "What's late on the team?"

Optionally filter by assignee or project.`,
    inputSchema: {
      type: "object",
      properties: {
        assignee_email: { type: "string", description: "Filter by assignee email or name (optional). Defaults to all team members." },
        project_id: { type: "string", description: "Filter by ProjectID (optional)" },
      },
      required: [],
    },
  },
  {
    name: "reassign_task",
    description: `Change the assignee of a task. Use for:
  - "Reassign T023 to Sarah"
  - "Move the budget task from Jair to Maria"

Resolves names to People Row IDs automatically.`,
    inputSchema: {
      type: "object",
      properties: {
        task_id: { type: "string", description: "TaskID to reassign" },
        assignee_email: { type: "string", description: "New assignee email or name (Ref → People)" },
      },
      required: ["task_id", "assignee_email"],
    },
  },
  {
    name: "approve_pto_request",
    description: `Approve a PTO request (manager action). Use for:
  - "Approve PTO request PTO12345678"
  - "Approve Sarah's time-off request"`,
    inputSchema: {
      type: "object",
      properties: {
        request_id: { type: "string", description: "RequestID of the PTO request to approve" },
        notes: { type: "string", description: "Optional notes or comments on the approval" },
      },
      required: ["request_id"],
    },
  },
  {
    name: "reject_pto_request",
    description: `Reject a PTO request (manager action). Use for:
  - "Reject PTO request PTO12345678"
  - "Deny Sarah's request — we're short staffed that week"`,
    inputSchema: {
      type: "object",
      properties: {
        request_id: { type: "string", description: "RequestID of the PTO request to reject" },
        notes: { type: "string", description: "Reason for rejection (recommended)" },
      },
      required: ["request_id"],
    },
  },
  {
    name: "get_my_time_summary",
    description: `Get a rolled-up time summary for a user — total hours by project, for a given period. Use for:
  - "How many hours did I log this week?"
  - "Show me my time by project for June"
  - "What did I work on this month?"

Defaults to the current week if no dates are provided.`,
    inputSchema: {
      type: "object",
      properties: {
        user_email: { type: "string", description: "Filter by user email. Defaults to current user if omitted." },
        from_date: { type: "string", description: "Start date YYYY-MM-DD (optional, defaults to Monday of current week)" },
        to_date: { type: "string", description: "End date YYYY-MM-DD (optional, defaults to today)" },
      },
      required: [],
    },
  },
  {
    name: "get_weekly_digest",
    description: "Retrieve a summary of the user's current week: open tasks, this week's calendar events, and hours logged Mon–today. Useful for Friday reviews or Monday planning.",
    inputSchema: {
      type: "object",
      properties: {
        user_email: { type: "string", description: "Filter digest by email. Defaults to current user if omitted." },
      },
      required: [],
    },
  },
  {
    name: "get_missions",
    description: `Get missions (strategic objectives) from the Missions table. Use for:
  - "What are our current missions?"
  - "Show missions under MBC"
  - "List all active missions"

Missions link to Enterprises and can have tasks linked to them.`,
    inputSchema: {
      type: "object",
      properties: {
        enterprise_id: { type: "string", description: "Filter by EnterpriseID (optional)" },
        name_search: { type: "string", description: "Partial mission name to search for (optional)" },
      },
      required: [],
    },
  },
  {
    name: "get_initiatives",
    description: `Get initiatives from the Initiatives table. Use for:
  - "What initiatives are we running?"
  - "Show initiatives under Mission X"
  - "List all initiatives for MBC"

Initiatives sit below Missions in the org hierarchy.`,
    inputSchema: {
      type: "object",
      properties: {
        mission_id: { type: "string", description: "Filter by MissionID (optional)" },
        name_search: { type: "string", description: "Partial initiative name to search for (optional)" },
      },
      required: [],
    },
  },
  {
    name: "get_rocks",
    description: `Get Rocks (quarterly 90-day goals) from the Rocks table. Use for:
  - "What are our rocks this quarter?"
  - "Show rocks for MBC Q3 2026"
  - "What are Jair's rocks?"
  - "List all organizational rocks"

Rocks follow EOS (Entrepreneurial Operating System) methodology.
RockID format: R-{EnterpriseCode}-{Year}Q{Quarter}-{sequence}
Status values: On Track | Off Track | Done | Missed
Scope values: Organizational Rock | Individual Rock`,
    inputSchema: {
      type: "object",
      properties: {
        enterprise_id:   { type: "string", description: "Filter by EnterpriseID (optional)" },
        assignee_email:  { type: "string", description: "Filter by assignee email or name (optional)" },
        quarter:         { type: "string", enum: ["Q1", "Q2", "Q3", "Q4"], description: "Filter by quarter (optional)" },
        year:            { type: "string", description: "Filter by year e.g. 2026 (optional)" },
        status:          { type: "string", enum: ["On Track", "Off Track", "Done", "Missed"], description: "Filter by status (optional)" },
        scope:           { type: "string", enum: ["Organizational Rock", "Individual Rock"], description: "Filter by scope (optional)" },
        name_search:     { type: "string", description: "Partial rock name to search for (optional)" },
      },
      required: [],
    },
  },
  {
    name: "get_rock_detail",
    description: `Get full detail for a specific Rock by its RockID. Use for:
  - "Tell me about rock R-EP-2026Q3-001"
  - "What's the success criteria for that rock?"`,
    inputSchema: {
      type: "object",
      properties: {
        rock_id: { type: "string", description: "RockID (e.g. R-EP-2026Q3-001)" },
      },
      required: ["rock_id"],
    },
  },
  {
    name: "get_overdue_rocks",
    description: `Get Rocks that are past their due date and not yet Done. Use for:
  - "What rocks are overdue?"
  - "Show past-due rocks for MBC"
  - "Which rocks did we miss?"`,
    inputSchema: {
      type: "object",
      properties: {
        enterprise_id:  { type: "string", description: "Filter by EnterpriseID (optional)" },
        assignee_email: { type: "string", description: "Filter by assignee email or name (optional)" },
      },
      required: [],
    },
  },
  {
    name: "create_rock",
    description: `Create a new Rock (quarterly goal). The RockID is generated server-side — never supply one.

BEFORE calling:
  1. Know the EnterpriseID — call list_enterprises if unsure
  2. Know the Quarter (Q1–Q4) and Year
  3. Know the assignee email if assigning to a person

Status defaults to "On Track". Scope defaults to "Individual Rock".`,
    inputSchema: {
      type: "object",
      properties: {
        rock_name:        { type: "string", description: "Name of the Rock" },
        enterprise_id:    { type: "string", description: "EnterpriseID this Rock belongs to" },
        quarter:          { type: "string", enum: ["Q1", "Q2", "Q3", "Q4"], description: "Quarter (Q1–Q4)" },
        year:             { type: "string", description: "Year e.g. 2026" },
        scope:            { type: "string", enum: ["Organizational Rock", "Individual Rock"], description: "Defaults to Individual Rock" },
        assignee_email:   { type: "string", description: "Email or name of assignee (optional)" },
        mission_id:       { type: "string", description: "MissionID to link (optional)" },
        due_date:         { type: "string", description: "Due date YYYY-MM-DD (optional)" },
        success_criteria: { type: "string", description: "What does Done look like? (optional)" },
      },
      required: ["rock_name", "enterprise_id", "quarter", "year"],
    },
  },
  {
    name: "update_rock_status",
    description: `Update the status of a Rock. Use for:
  - "Mark rock R-EP-2026Q3-001 as Done"
  - "Set that rock to Off Track"
  - "We completed rock R-MBC-2026Q3-005"

Status values: On Track | Off Track | Done | Missed`,
    inputSchema: {
      type: "object",
      properties: {
        rock_id:        { type: "string", description: "RockID to update" },
        status:         { type: "string", enum: ["On Track", "Off Track", "Done", "Missed"] },
      },
      required: ["rock_id", "status"],
    },
  },
  {
    name: "get_enterprise_vision",
    description: `Get the vision statement and vision pictures for one or all enterprises. Use for:
  - "What's the vision for MBC?"
  - "Show me our org vision"
  - "What does our vision picture look like for EP?"

Returns VisionStatement from Enterprises and any VisionPictures records.`,
    inputSchema: {
      type: "object",
      properties: {
        enterprise_id: { type: "string", description: "EnterpriseID (optional — omit for all enterprises)" },
      },
      required: [],
    },
  },
  {
    name: "list_enterprises",
    description: `List all enterprises with their IDs, names, and codes. Use this when you need an EnterpriseID for create_rock or filtering other tools.`,
    inputSchema: {
      type: "object",
      properties: {},
      required: [],
    },
  },
  {
    name: "get_calendar_events",
    description: `Get calendar events synced from Google Calendar. Use for:
  - "What's on my calendar this week?"
  - "Show me events for jair from March 10 to March 17"
  - "What calendar events are linked to a specific project?"

All filters are optional.`,
    inputSchema: {
      type: "object",
      properties: {
        user_email: { type: "string", description: "Filter by event owner's email. Defaults to current user if omitted." },
        from_date: { type: "string", description: "Filter events starting on or after this date YYYY-MM-DD" },
        to_date: { type: "string", description: "Filter events starting on or before this date YYYY-MM-DD" },
        project_id: { type: "string", description: "Filter by AI-suggested ProjectID_Suggested (optional)" },
      },
      required: [],
    },
  },
];

const USE_WHEN: Record<string, string> = {
  find_records: "an Admin needs raw rows from a table that no other tool covers",
  get_record: "an Admin needs one raw row by its primary key",
  create_record: "an Admin needs to add a row to a table that no other tool covers",
  update_record: "an Admin needs to edit a row that no other tool covers",
  delete_record: "an Admin explicitly asks to delete a record",
  get_current_user: "you need to know who is signed in or their role",
  start_timer: "the user starts working on a task and wants time tracked",
  stop_timer: "the user finishes or pauses work on a timed task",
  get_daily_digest: "the user asks about their day: open tasks, today's events, hours today",
  find_person: "the user names a person and you need their email",
  get_projects: "the user asks about projects or you need a ProjectID",
  create_task: "the user wants to add a new task",
  log_time: "the user reports time already spent on a task",
  get_my_tasks: "the user asks for their tasks or what's on their plate",
  complete_task: "the user says a task is done",
  update_task_status: "the user moves a task to another status",
  add_comment: "the user wants to leave a note on a task",
  get_task_detail: "the user wants everything about one task: comments and time included",
  get_pto_balance: "the user asks how much PTO they have left",
  get_time_report: "the user asks for hours by project, enterprise or week",
  get_team_workload: "an Admin asks about the whole team's open tasks",
  submit_pto_request: "the user wants to request time off",
  get_org_context: "the user asks about Manna's enterprises",
  get_holidays: "the user asks about company holidays",
  get_pto_policy: "the user asks how much PTO a position gets",
  get_active_timer: "the user asks whether a timer is running",
  search_tasks: "the user refers to a task by name or keyword",
  get_overdue_tasks: "the user asks what is overdue or late",
  reassign_task: "the user wants a task assigned to someone else",
  approve_pto_request: "an Admin approves a PTO request",
  reject_pto_request: "an Admin rejects a PTO request",
  get_my_time_summary: "the user asks how many hours they logged in a period",
  get_weekly_digest: "the user wants a summary of their week",
  get_missions: "the user asks about missions",
  get_initiatives: "the user asks about initiatives",
  get_rocks: "the user asks about Rocks (quarterly goals)",
  get_rock_detail: "the user asks about one specific Rock",
  get_overdue_rocks: "the user asks which Rocks are late or missed",
  create_rock: "the user wants to set a new quarterly Rock",
  update_rock_status: "the user reports progress on a Rock",
  get_enterprise_vision: "the user asks about an enterprise's vision",
  list_enterprises: "you need an EnterpriseID",
  get_calendar_events: "the user asks what's on their calendar",
};

// Tools whose result is always a list of rows; they return { items: [...] } as structured content.
const LIST_TOOLS = new Set([
  "find_records", "find_person", "get_projects", "get_my_tasks", "search_tasks", "get_overdue_tasks",
  "get_team_workload", "get_holidays", "get_pto_policy", "get_calendar_events", "get_missions",
  "get_initiatives", "get_rocks", "get_rock_detail", "get_overdue_rocks", "list_enterprises",
  "get_time_report", "get_org_context",
]);

const ROWS_SCHEMA = {
  type: "object" as const,
  properties: { items: { type: "array", items: { type: "object" } } },
  required: ["items"],
};

// Clients such as ChatGPT treat tools without readOnlyHint as write actions needing approval.
const annotatedTools: Tool[] = tools.map((tool) => {
  const readOnly = /^(get|find|search|list)_/.test(tool.name);
  const adminNote = ADMIN_ONLY_TOOLS.has(tool.name) ? " Admins only." : "";
  return {
    ...tool,
    description: `Use this when ${USE_WHEN[tool.name]}.${adminNote}\n\n${tool.description}`,
    ...(LIST_TOOLS.has(tool.name) && { outputSchema: ROWS_SCHEMA }),
    annotations: {
      readOnlyHint: readOnly,
      destructiveHint: tool.name === "delete_record",
      openWorldHint: false,
    },
  };
});

const missing = tools.filter((t) => !USE_WHEN[t.name]).map((t) => t.name);
if (missing.length) throw new Error(`USE_WHEN is missing: ${missing.join(", ")}`);

// ─── Tool handlers ──────────────────────────────────────────────────────────

async function handleFindRecords(args: { table: string; selector?: string }) {
  await requireAdmin("query raw tables");
  const properties: Record<string, unknown> = {};
  if (args.selector) properties.Selector = args.selector;
  return appsheetAction(args.table, "Find", [], properties);
}

async function handleGetRecord(args: { table: string; key_column: string; key_value: string }) {
  await requireAdmin("read raw records");
  return appsheetAction(args.table, "Find", [{ [args.key_column]: args.key_value }]);
}

async function handleCreateRecord(args: { table: string; data: Record<string, unknown> }) {
  await requireAdmin("create raw records");
  guardWritable(args.table);
  return appsheetAction(args.table, "Add", [args.data]);
}

async function handleUpdateRecord(args: {
  table: string; key_column: string; key_value: string; updates: Record<string, unknown>;
}) {
  await requireAdmin("edit raw records");
  guardWritable(args.table);
  const row = { [args.key_column]: args.key_value, ...args.updates };
  return appsheetAction(args.table, "Edit", [row]);
}

async function handleDeleteRecord(args: { table: string; key_column: string; key_value: string }) {
  await requireAdmin("delete records");
  guardWritable(args.table);
  return appsheetAction(args.table, "Delete", [{ [args.key_column]: args.key_value }]);
}

async function handleFindPerson(args: { query: string }) {
  const isEmail = args.query.includes("@");
  const selector = isEmail
    ? `Filter(People, [Email] = ${lit(args.query)})`
    : `Filter(People, CONTAINS(LOWER([UserName]), LOWER(${lit(args.query)})))`;
  return appsheetAction("People", "Find", [], { Selector: selector });
}

// The People table holds PTO balances, roles and other personal fields.
// Non-admins only get the directory fields needed to refer to someone.
const DIRECTORY_FIELDS = ["Row ID", "Email", "UserName", "JobTitle", "Position"];

async function handleFindPersonTool(args: { query: string }) {
  const caller = await getCaller();
  const people = await handleFindPerson(args) as Record<string, unknown>[];
  if (caller.role === "Admin" || !Array.isArray(people)) return people;
  return people.map((p) => sameEmail(p.Email, caller.email)
    ? p
    : Object.fromEntries(DIRECTORY_FIELDS.filter((f) => f in p).map((f) => [f, p[f]])));
}

async function resolvePeopleRowId(queryOrEmail: string): Promise<string> {
  if (!queryOrEmail) return "";
  try {
    const people = await handleFindPerson({ query: queryOrEmail }) as Record<string, unknown>[];
    if (people && people.length > 0) {
      const rowId = people[0]["Row ID"] as string;
      if (rowId) return rowId;
    }
  } catch {
    // ignore
  }
  return queryOrEmail;
}

async function handleGetProjects(args: { status?: string; name_search?: string }) {
  const filters: string[] = [];
  if (args.status) filters.push(`[Status] = ${lit(args.status)}`);
  if (args.name_search) filters.push(`CONTAINS(LOWER([ProjectName]), LOWER(${lit(args.name_search)}))`);
  const properties: Record<string, unknown> = {};
  const sel = buildSelector("Projects", filters);
  if (sel) properties.Selector = sel;
  return appsheetAction("Projects", "Find", [], properties);
}

async function handleCreateTask(args: {
  task_name: string; created_by?: string; project_id?: string;
  assignee_email?: string; due_date?: string; priority?: string;
  status?: string; task_id?: string; repeat?: string;
  mission_id?: string; task_type?: string;
}) {
  const createdBy = await actingAs(args.created_by, "created_by");
  const row: Record<string, unknown> = {
    TaskName: args.task_name,
    Status: args.status ?? "To Do",
    CreatedBy: createdBy,
    CreatedAt: nowIso(),
  };
  if (args.task_id)       row.TaskID        = args.task_id;
  if (args.project_id)    row.ProjectID     = args.project_id;
  if (args.assignee_email) {
    row.AssigneeEmail = await resolvePeopleRowId(args.assignee_email);
  }
  if (args.due_date)      row.DueDate       = args.due_date;
  if (args.priority)      row.Prority       = args.priority; // AppSheet typo preserved
  if (args.repeat)        row["Repeat?"]    = args.repeat;
  if (args.mission_id)    row.MissionName   = args.mission_id;
  if (args.task_type)     row["Task Type"]  = args.task_type;
  return appsheetAction("Tasks", "Add", [row]);
}

async function handleLogTime(args: {
  task_id: string; duration_minutes: number; description?: string;
  created_by?: string; start_at?: string; end_at?: string;
}) {
  const createdBy = await actingAs(args.created_by, "created_by");
  await assertTaskAccess(args.task_id);
  const now = new Date();
  const endAt = args.end_at ?? nowIso();
  const startAt = args.start_at ?? new Date(now.getTime() - args.duration_minutes * 60_000)
    .toISOString().replace("T", " ").substring(0, 19);
  const timeEntryId = `TE${Date.now().toString().slice(-8)}`;
  return appsheetAction("TimeEntries", "Add", [{
    TimeEntryID: timeEntryId,
    TaskID: args.task_id,
    EntryDescription: args.description ?? "",
    StartAt: startAt,
    EndAt: endAt,
    DurationMinutes: args.duration_minutes,
    CreatedAt: endAt,
    CreatedBy: createdBy,
    Method: "Manual",
  }]);
}

async function handleGetMyTasks(args: { assignee_email?: string; status?: string; project_id?: string }) {
  const person = await targetPerson(args.assignee_email, "tasks");
  const rowId = person.rowId || await resolvePeopleRowId(person.email);
  const filters = [`[AssigneeEmail] = ${lit(rowId)}`];
  if (args.status)     filters.push(`[Status] = ${lit(args.status)}`);
  if (args.project_id) filters.push(`[ProjectID] = ${lit(args.project_id)}`);
  return appsheetAction("Tasks", "Find", [], { Selector: buildSelector("Tasks", filters) });
}

async function handleCompleteTask(args: { task_id: string }) {
  await assertTaskAccess(args.task_id);
  return appsheetAction("Tasks", "Edit", [{
    TaskID: args.task_id,
    Status: "Completed",
    CompletedAt: nowIso(),
  }]);
}

async function handleUpdateTaskStatus(args: { task_id: string; status: string }) {
  await assertTaskAccess(args.task_id);
  const row: Record<string, unknown> = { TaskID: args.task_id, Status: args.status };
  if (args.status === "Completed") row.CompletedAt = nowIso();
  return appsheetAction("Tasks", "Edit", [row]);
}

async function handleAddComment(args: { task_id: string; comment_text: string; added_by?: string }) {
  const addedBy = await actingAs(args.added_by, "added_by");
  await assertTaskAccess(args.task_id);
  const commentId = `C${Date.now().toString().slice(-8)}`;
  return appsheetAction("Comments", "Add", [{
    CommentID: commentId,
    TaskID: args.task_id,
    CommentText: args.comment_text,
    AddedBy: addedBy,
    CreatedAt: nowIso(),
  }]);
}

async function handleGetTaskDetail(args: { task_id: string }) {
  const task = await assertTaskAccess(args.task_id);
  const commentSel = `Filter(Comments,    [TaskID] = ${lit(args.task_id)})`;
  const timeSel    = `Filter(TimeEntries, [TaskID] = ${lit(args.task_id)})`;
  const [comments, timeEntries] = await Promise.all([
    appsheetAction("Comments",    "Find", [], { Selector: commentSel }),
    appsheetAction("TimeEntries", "Find", [], { Selector: timeSel }),
  ]);
  return { task: [task], comments, timeEntries };
}

async function handleGetPtoBalance(args: { email?: string }) {
  const person = await targetPerson(args.email, "PTO balance");
  const selector = `Filter(People, [Email] = ${lit(person.email)})`;
  return appsheetAction("People", "Find", [], { Selector: selector });
}

async function handleGetTimeReport(args: {
  user_email?: string; project_name?: string; enterprise_name?: string;
  from_date?: string; to_date?: string; week_start?: string;
}) {
  const caller = await getCaller();
  // Non-admins only ever get their own time; admins get everyone unless they filter.
  const userEmail = caller.role === "Admin"
    ? args.user_email
    : (await targetPerson(args.user_email, "time")).email;
  const filters: string[] = [];
  if (userEmail)            filters.push(`[UserEmail] = ${lit(userEmail)}`);
  if (args.project_name)    filters.push(`CONTAINS([ProjectName], ${lit(args.project_name)})`);
  if (args.enterprise_name) filters.push(`CONTAINS([EnterpriseName], ${lit(args.enterprise_name)})`);
  if (args.from_date)       filters.push(`[Date] >= ${lit(args.from_date)}`);
  if (args.to_date)         filters.push(`[Date] <= ${lit(args.to_date)}`);
  if (args.week_start)      filters.push(`[WeekStart] = ${lit(args.week_start)}`);
  const properties: Record<string, unknown> = {};
  const sel = buildSelector("TimeFacts", filters);
  if (sel) properties.Selector = sel;
  return appsheetAction("TimeFacts", "Find", [], properties);
}

async function handleGetTeamWorkload(args: { status?: string; project_id?: string }) {
  await requireAdmin("see the whole team's workload");
  const filters: string[] = [];
  if (args.status) {
    filters.push(`[Status] = ${lit(args.status)}`);
  } else {
    filters.push(`IN([Status], {"To Do", "In Progress", "Blocked"})`);
  }
  if (args.project_id) filters.push(`[ProjectID] = ${lit(args.project_id)}`);
  return appsheetAction("Tasks", "Find", [], { Selector: buildSelector("Tasks", filters) });
}

async function handleSubmitPtoRequest(args: {
  requester_email?: string; type: string; start_date: string;
  end_date: string; day_count: number; reason?: string;
  emergency?: boolean; half_portion?: string;
  comp_time_travel_days?: number; request_id?: string;
}) {
  const requesterEmail = await actingAs(args.requester_email, "requester_email");
  const requestId = args.request_id ?? `PTO${Date.now().toString().slice(-8)}`;
  return appsheetAction("PTO_Requests", "Add", [{
    RequestID: requestId,
    Requester: requesterEmail,
    Type: args.type,
    StartDate: args.start_date,
    EndDate: args.end_date,
    DayCount: args.day_count,
    SubmittedAt: nowIso(),
    Status: "Submitted",
    ...(args.reason                 && { Reason: args.reason }),
    ...(args.emergency !== undefined && { Emergency: args.emergency }),
    ...(args.half_portion           && { HalfPortion: args.half_portion }),
    ...(args.comp_time_travel_days !== undefined && { CompTime_TravelDays: args.comp_time_travel_days }),
  }]);
}

async function handleGetOrgContext(args: { enterprise_name?: string }) {
  const properties: Record<string, unknown> = {};
  if (args.enterprise_name) {
    properties.Selector = `Filter(Enterprises, CONTAINS(LOWER([EnterpriseName]), LOWER(${lit(args.enterprise_name)})))`;
  }
  return appsheetAction("Enterprises", "Find", [], properties);
}

async function handleGetHolidays(args: { from_date?: string; to_date?: string }) {
  const filters: string[] = [];
  if (args.from_date) filters.push(`[Date] >= ${lit(args.from_date)}`);
  if (args.to_date)   filters.push(`[Date] <= ${lit(args.to_date)}`);
  const properties: Record<string, unknown> = {};
  const sel = buildSelector("OrgHolidays", filters);
  if (sel) properties.Selector = sel;
  return appsheetAction("OrgHolidays", "Find", [], properties);
}

async function handleGetPtoPolicy(args: { position?: string }) {
  const properties: Record<string, unknown> = {};
  if (args.position) {
    properties.Selector = `Filter(PTO_Policy, [Position] = ${lit(args.position)})`;
  }
  return appsheetAction("PTO_Policy", "Find", [], properties);
}

async function handleGetCalendarEvents(args: {
  user_email?: string; from_date?: string; to_date?: string; project_id?: string;
}) {
  const person = await targetPerson(args.user_email, "calendar");
  const filters: string[] = [`[UserEmail] = ${lit(person.email)}`];
  if (args.from_date)   filters.push(`[StartAt] >= ${lit(args.from_date)}`);
  if (args.to_date)     filters.push(`[StartAt] <= ${lit(args.to_date)}`);
  if (args.project_id)  filters.push(`[ProjectID_Suggested] = ${lit(args.project_id)}`);
  return appsheetAction("CalendarEvents", "Find", [], { Selector: buildSelector("CalendarEvents", filters) });
}

async function handleGetCurrentUser() {
  const email = getCurrentUserEmail();
  if (!email) {
    return {
      email: null,
      role: null,
      profile: null,
      warning: "Could not tell who is signed in. Ask the user to reconnect the Manna app.",
    };
  }
  const caller = await getCaller();
  const people = await handleFindPerson({ query: email }) as Record<string, unknown>[];
  const profile = Array.isArray(people) ? people.find((p) => sameEmail(p.Email, email)) ?? null : null;
  return { email: caller.email, role: caller.role, profile };
}

async function handleStartTimer(args: { task_id: string; description?: string; created_by?: string }) {
  const createdBy = await actingAs(args.created_by, "created_by");
  await assertTaskAccess(args.task_id);

  // Check if there's already an active running timer for this user
  const checkSel = `Filter(TimeEntries, AND([CreatedBy] = ${lit(createdBy)}, ISBLANK([EndAt])))`;
  const openTimers = await appsheetAction("TimeEntries", "Find", [], { Selector: checkSel }) as Record<string, unknown>[];
  if (Array.isArray(openTimers) && openTimers.length > 0) {
    throw new Error(`You already have a running timer on task "${openTimers[0].TaskID}". Stop it first.`);
  }

  const startAt = nowIso();
  const timeEntryId = `TE${Date.now().toString().slice(-8)}`;
  return appsheetAction("TimeEntries", "Add", [{
    TimeEntryID: timeEntryId,
    TaskID: args.task_id,
    EntryDescription: args.description ?? "",
    StartAt: startAt,
    EndAt: "",
    DurationMinutes: 0,
    CreatedAt: startAt,
    CreatedBy: createdBy,
    Method: "Timer",
  }]);
}

async function handleStopTimer(args: { task_id?: string; description?: string }) {
  const { email } = await getCaller();

  // Find the user's active timer
  const filters = [
    `[CreatedBy] = ${lit(email)}`,
    `ISBLANK([EndAt])`
  ];
  if (args.task_id) {
    filters.push(`[TaskID] = ${lit(args.task_id)}`);
  }

  const checkSel = buildSelector("TimeEntries", filters);
  const openTimers = await appsheetAction("TimeEntries", "Find", [], { Selector: checkSel }) as Record<string, unknown>[];
  if (!Array.isArray(openTimers) || openTimers.length === 0) {
    throw new Error("No active timer found to stop.");
  }

  const activeTimer = openTimers[0];
  const startAtStr = activeTimer.StartAt as string;

  // AppSheet date format is MM/DD/YYYY HH:MM:SS or YYYY-MM-DD HH:MM:SS. We need to normalize it for JS parsing.
  const startAt = new Date(startAtStr.replace(" ", "T"));
  const now = new Date();

  let duration = 0;
  if (!isNaN(startAt.getTime())) {
    duration = Math.max(1, Math.round((now.getTime() - startAt.getTime()) / 60_000));
  }

  const updates: Record<string, unknown> = {
    TimeEntryID: activeTimer.TimeEntryID,
    EndAt: nowIso(),
    DurationMinutes: duration,
  };
  if (args.description !== undefined) {
    updates.EntryDescription = args.description;
  }

  return appsheetAction("TimeEntries", "Edit", [updates]);
}

async function handleGetDailyDigest(args: { user_email?: string }) {
  const person = await targetPerson(args.user_email, "daily digest");
  const email = person.email;
  const rowId = person.rowId || await resolvePeopleRowId(email);
  const todayStr = new Date().toISOString().split("T")[0];

  const taskSel = buildSelector("Tasks", [
    `[AssigneeEmail] = ${lit(rowId)}`,
    `IN([Status], {"To Do", "In Progress", "Blocked"})`
  ]);
  const eventSel = buildSelector("CalendarEvents", [
    `[UserEmail] = ${lit(email)}`,
    `[StartAt] >= "${todayStr} 00:00:00"`,
    `[StartAt] <= "${todayStr} 23:59:59"`
  ]);
  const timeSel = buildSelector("TimeEntries", [
    `[CreatedBy] = ${lit(email)}`,
    `[StartAt] >= "${todayStr} 00:00:00"`
  ]);

  const [tasks, events, timeEntries] = await Promise.all([
    appsheetAction("Tasks", "Find", [], { Selector: taskSel }),
    appsheetAction("CalendarEvents", "Find", [], { Selector: eventSel }),
    appsheetAction("TimeEntries", "Find", [], { Selector: timeSel }),
  ]);

  return {
    user: { email, rowId },
    today: todayStr,
    open_tasks: tasks,
    today_events: events,
    today_time_entries: timeEntries
  };
}

async function handleGetActiveTimer(args: { created_by?: string }) {
  const { email } = await targetPerson(args.created_by, "timers");
  const selector = `Filter(TimeEntries, AND([CreatedBy] = ${lit(email)}, ISBLANK([EndAt])))`;
  const timers = await appsheetAction("TimeEntries", "Find", [], { Selector: selector }) as Record<string, unknown>[];
  if (!Array.isArray(timers) || timers.length === 0) return { active: false, timer: null };
  return { active: true, timer: timers[0] };
}

async function handleSearchTasks(args: { query: string; status?: string; assignee_email?: string }) {
  const filters: string[] = [`CONTAINS(LOWER([TaskName]), LOWER(${lit(args.query)}))`];
  if (args.status) filters.push(`[Status] = ${lit(args.status)}`);
  if (args.assignee_email) {
    const rowId = await resolvePeopleRowId(args.assignee_email);
    filters.push(`[AssigneeEmail] = ${lit(rowId)}`);
  }
  return appsheetAction("Tasks", "Find", [], { Selector: buildSelector("Tasks", await restrictTasks(filters)) });
}

async function handleGetOverdueTasks(args: { assignee_email?: string; project_id?: string }) {
  const today = new Date().toISOString().split("T")[0];
  const filters: string[] = [
    `[DueDate] < ${lit(today)}`,
    `NOT(IN([Status], {"Completed"}))`,
    `NOT(ISBLANK([DueDate]))`,
  ];
  if (args.assignee_email) {
    const rowId = await resolvePeopleRowId(args.assignee_email);
    filters.push(`[AssigneeEmail] = ${lit(rowId)}`);
  }
  if (args.project_id) filters.push(`[ProjectID] = ${lit(args.project_id)}`);
  return appsheetAction("Tasks", "Find", [], { Selector: buildSelector("Tasks", await restrictTasks(filters)) });
}

async function handleReassignTask(args: { task_id: string; assignee_email: string }) {
  await assertTaskAccess(args.task_id);
  const rowId = await resolvePeopleRowId(args.assignee_email);
  return appsheetAction("Tasks", "Edit", [{ TaskID: args.task_id, AssigneeEmail: rowId }]);
}

async function reviewPtoRequest(args: { request_id: string; notes?: string }, status: "Approved" | "Rejected") {
  const admin = await requireAdmin(`${status === "Approved" ? "approve" : "reject"} PTO requests`);
  const row: Record<string, unknown> = {
    RequestID: args.request_id,
    Status: status,
    ReviewedBy: admin.email, // always the signed-in admin, for the audit trail
    ReviewedAt: nowIso(),
  };
  if (args.notes) row.ReviewNotes = args.notes;
  return appsheetAction("PTO_Requests", "Edit", [row]);
}

async function handleApprovePtoRequest(args: { request_id: string; notes?: string }) {
  return reviewPtoRequest(args, "Approved");
}

async function handleRejectPtoRequest(args: { request_id: string; notes?: string }) {
  return reviewPtoRequest(args, "Rejected");
}

function getMondayOfCurrentWeek(): string {
  const now = new Date();
  const day = now.getDay(); // 0=Sun, 1=Mon, ...
  const diff = day === 0 ? -6 : 1 - day;
  const monday = new Date(now);
  monday.setDate(now.getDate() + diff);
  return monday.toISOString().split("T")[0];
}

async function handleGetMyTimeSummary(args: { user_email?: string; from_date?: string; to_date?: string }) {
  const { email } = await targetPerson(args.user_email, "time");
  const fromDate = args.from_date ?? getMondayOfCurrentWeek();
  const toDate   = args.to_date   ?? new Date().toISOString().split("T")[0];

  const filters = [
    `[UserEmail] = ${lit(email)}`,
    `[Date] >= ${lit(fromDate)}`,
    `[Date] <= ${lit(toDate)}`,
  ];
  const rows = await appsheetAction("TimeFacts", "Find", [], { Selector: buildSelector("TimeFacts", filters) }) as Record<string, unknown>[];

  // Roll up by project
  const byProject: Record<string, number> = {};
  let totalMinutes = 0;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const project = (row.ProjectName as string) ?? "Unassigned";
      const mins = Number(row.DurationMinutes ?? 0);
      byProject[project] = (byProject[project] ?? 0) + mins;
      totalMinutes += mins;
    }
  }

  return {
    user: email,
    period: { from: fromDate, to: toDate },
    total_hours: +(totalMinutes / 60).toFixed(2),
    by_project: Object.entries(byProject).map(([project, minutes]) => ({
      project,
      hours: +(minutes / 60).toFixed(2),
    })).sort((a, b) => b.hours - a.hours),
    raw_rows: rows,
  };
}

async function handleGetWeeklyDigest(args: { user_email?: string }) {
  const person    = await targetPerson(args.user_email, "weekly digest");
  const email     = person.email;
  const rowId     = person.rowId || await resolvePeopleRowId(email);
  const todayStr  = new Date().toISOString().split("T")[0];
  const mondayStr = getMondayOfCurrentWeek();

  const taskSel = buildSelector("Tasks", [
    `[AssigneeEmail] = ${lit(rowId)}`,
    `IN([Status], {"To Do", "In Progress", "Blocked"})`,
  ]);
  const eventSel = buildSelector("CalendarEvents", [
    `[UserEmail] = ${lit(email)}`,
    `[StartAt] >= "${mondayStr} 00:00:00"`,
    `[StartAt] <= "${todayStr} 23:59:59"`,
  ]);
  const timeSel = buildSelector("TimeEntries", [
    `[CreatedBy] = ${lit(email)}`,
    `[StartAt] >= "${mondayStr} 00:00:00"`,
  ]);

  const [tasks, events, timeEntries] = await Promise.all([
    appsheetAction("Tasks",         "Find", [], { Selector: taskSel }),
    appsheetAction("CalendarEvents", "Find", [], { Selector: eventSel }),
    appsheetAction("TimeEntries",   "Find", [], { Selector: timeSel }),
  ]);

  return {
    user: { email, rowId },
    week: { from: mondayStr, to: todayStr },
    open_tasks: tasks,
    week_events: events,
    week_time_entries: timeEntries,
  };
}

async function handleGetMissions(args: { enterprise_id?: string; name_search?: string }) {
  const filters: string[] = [];
  if (args.enterprise_id) filters.push(`[EnterpriseID] = ${lit(args.enterprise_id)}`);
  if (args.name_search)   filters.push(`CONTAINS(LOWER([MissionName]), LOWER(${lit(args.name_search)}))`);
  const properties: Record<string, unknown> = {};
  const sel = buildSelector("Missions", filters);
  if (sel) properties.Selector = sel;
  return appsheetAction("Missions", "Find", [], properties);
}

async function handleGetInitiatives(args: { mission_id?: string; name_search?: string }) {
  const filters: string[] = [];
  if (args.mission_id)  filters.push(`[MissionID] = ${lit(args.mission_id)}`);
  if (args.name_search) filters.push(`CONTAINS(LOWER([InitiativeName]), LOWER(${lit(args.name_search)}))`);
  const properties: Record<string, unknown> = {};
  const sel = buildSelector("Initiatives", filters);
  if (sel) properties.Selector = sel;
  return appsheetAction("Initiatives", "Find", [], properties);
}

async function handleGetRocks(args: {
  enterprise_id?: string; assignee_email?: string; quarter?: string;
  year?: string; status?: string; scope?: string; name_search?: string;
}) {
  const filters: string[] = [];
  if (args.enterprise_id)  filters.push(`[EnterpriseID] = ${lit(args.enterprise_id)}`);
  if (args.quarter)        filters.push(`[Quarter] = ${lit(args.quarter)}`);
  if (args.year)           filters.push(`[Year] = ${lit(args.year)}`);
  if (args.status)         filters.push(`[Status] = ${lit(args.status)}`);
  if (args.scope)          filters.push(`[Scope] = ${lit(args.scope)}`);
  if (args.name_search)    filters.push(`CONTAINS(LOWER([RockName]), LOWER(${lit(args.name_search)}))`);
  if (args.assignee_email) {
    const rowId = await resolvePeopleRowId(args.assignee_email);
    filters.push(`[AssigneeEmail] = ${lit(rowId)}`);
  }
  const properties: Record<string, unknown> = {};
  const sel = buildSelector("Rocks", filters);
  if (sel) properties.Selector = sel;
  return appsheetAction("Rocks", "Find", [], properties);
}

async function handleGetRockDetail(args: { rock_id: string }) {
  return appsheetAction("Rocks", "Find", [], {
    Selector: `Filter(Rocks, [RockID] = ${lit(args.rock_id)})`,
  });
}

async function handleGetOverdueRocks(args: { enterprise_id?: string; assignee_email?: string }) {
  const today = new Date().toISOString().split("T")[0];
  const filters: string[] = [
    `[DueDate] < ${lit(today)}`,
    `NOT(ISBLANK([DueDate]))`,
    `NOT(IN([Status], {"Done"}))`,
  ];
  if (args.enterprise_id) filters.push(`[EnterpriseID] = ${lit(args.enterprise_id)}`);
  if (args.assignee_email) {
    const rowId = await resolvePeopleRowId(args.assignee_email);
    filters.push(`[AssigneeEmail] = ${lit(rowId)}`);
  }
  return appsheetAction("Rocks", "Find", [], { Selector: buildSelector("Rocks", filters) });
}

async function handleCreateRock(args: {
  rock_name: string; enterprise_id: string; quarter: string; year: string;
  scope?: string; assignee_email?: string; mission_id?: string;
  due_date?: string; success_criteria?: string;
}) {
  const caller = await getCaller();
  if (caller.role !== "Admin") {
    if (args.scope === "Organizational Rock") throw new AccessDenied("Only Admins can create Organizational Rocks.");
    const assignee = await targetPerson(args.assignee_email, "rocks");
    args = { ...args, scope: "Individual Rock", assignee_email: assignee.email };
  }

  // Get enterprise to derive its code for the RockID
  const enterprises = await appsheetAction("Enterprises", "Find", [], {
    Selector: `Filter(Enterprises, [EnterpriseID] = ${lit(args.enterprise_id)})`,
  }) as Record<string, unknown>[];
  if (!Array.isArray(enterprises) || enterprises.length === 0) {
    throw new Error(`Enterprise not found: ${args.enterprise_id}. Call list_enterprises to get valid IDs.`);
  }
  const enterprise = enterprises[0];
  const enterpriseCode = (
    enterprise.EnterpriseCode ?? enterprise.EnterpriseName ?? args.enterprise_id
  ) as string;

  // Find existing rocks for this enterprise/year/quarter to avoid ID collision
  const existingRocks = await appsheetAction("Rocks", "Find", [], {
    Selector: buildSelector("Rocks", [
      `[EnterpriseID] = ${lit(args.enterprise_id)}`,
      `[Year] = ${lit(args.year)}`,
      `[Quarter] = ${lit(args.quarter)}`,
    ]),
  }) as Record<string, unknown>[];

  const prefix = `R-${enterpriseCode}-${args.year}${args.quarter}-`;
  let maxSeq = 0;
  if (Array.isArray(existingRocks)) {
    for (const rock of existingRocks) {
      const id = rock.RockID as string;
      if (id && id.startsWith(prefix)) {
        const seq = parseInt(id.slice(prefix.length), 10);
        if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
      }
    }
  }

  const rockId = `${prefix}${String(maxSeq + 1).padStart(3, "0")}`;
  const row: Record<string, unknown> = {
    RockID:        rockId,
    RockName:      args.rock_name,
    Scope:         args.scope ?? "Individual Rock",
    EnterpriseID:  args.enterprise_id,
    Quarter:       args.quarter,
    Year:          args.year,
    Status:        "On Track",
    StatusUpdated: nowIso(),
  };
  if (args.assignee_email)   row.AssigneeEmail    = await resolvePeopleRowId(args.assignee_email);
  if (args.mission_id)       row.MissionID        = args.mission_id;
  if (args.due_date)         row.DueDate          = args.due_date;
  if (args.success_criteria) row.SuccessCriteria  = args.success_criteria;

  return appsheetAction("Rocks", "Add", [row]);
}

async function handleUpdateRockStatus(args: { rock_id: string; status: string }) {
  const caller = await getCaller();
  if (caller.role !== "Admin") {
    const rocks = await appsheetAction("Rocks", "Find", [], {
      Selector: `Filter(Rocks, [RockID] = ${lit(args.rock_id)})`,
    }) as Record<string, unknown>[];
    const rock = Array.isArray(rocks) ? rocks[0] : undefined;
    const assignee = String(rock?.AssigneeEmail ?? "");
    const mine = rock && ((caller.rowId !== "" && assignee === caller.rowId) || sameEmail(assignee, caller.email));
    if (!mine) throw new AccessDenied(`You can only update Rocks assigned to you. Rock ${args.rock_id} is not one of them.`);
  }
  const updatedBy = caller.email; // always the signed-in person, for the audit trail
  return appsheetAction("Rocks", "Edit", [{
    RockID:            args.rock_id,
    Status:            args.status,
    StatusUpdated:     nowIso(),
    StatusUpdatedBy:   updatedBy,
  }]);
}

async function handleGetEnterpriseVision(args: { enterprise_id?: string }) {
  const enterpriseProperties: Record<string, unknown> = {};
  if (args.enterprise_id) {
    enterpriseProperties.Selector = `Filter(Enterprises, [EnterpriseID] = ${lit(args.enterprise_id)})`;
  }
  const visionProperties: Record<string, unknown> = {};
  if (args.enterprise_id) {
    visionProperties.Selector = `Filter(VisionPictures, [EnterpriseID] = ${lit(args.enterprise_id)})`;
  }
  const [enterprises, visionPictures] = await Promise.all([
    appsheetAction("Enterprises", "Find", [], enterpriseProperties),
    appsheetAction("VisionPictures", "Find", [], visionProperties).catch(() => []),
  ]);
  return { enterprises, visionPictures };
}

async function handleListEnterprises() {
  return appsheetAction("Enterprises", "Find", [], {});
}

// ─── Server setup ───────────────────────────────────────────────────────────

// Shown to the model when it connects. The key guidance is kept in the first 512 characters.
const SERVER_INSTRUCTIONS = `Manna Family task, time, PTO and goals data from AppSheet, for the signed-in @wearemanna.org user.
- "My tasks" → get_my_tasks. Find a task by name → search_tasks. Full task info → get_task_detail.
- Before create_task, call get_projects and use its exact ProjectID. Never invent IDs.
- Use find_person to turn a name into an email.
- Non-admins can only see and change their own tasks, time, PTO and calendar; say so if a tool refuses.
- Confirm with the user before any tool that changes data.`;

// Runs fn with the signed-in user (from the OAuth token) available to every handler.
function withUser<T>(email: unknown, fn: () => Promise<T>): Promise<T> {
  return typeof email === "string" ? requestContext.run({ email }, fn) : fn();
}

async function toolsFor(): Promise<Tool[]> {
  if (!getCurrentUserEmail()) return annotatedTools;
  try {
    const caller = await getCaller();
    if (caller.role === "Admin") return annotatedTools;
  } catch {
    // If the role can't be read, fall back to the non-admin list.
  }
  return annotatedTools.filter((t) => !ADMIN_ONLY_TOOLS.has(t.name));
}

export function createServer(): Server {
const server = new Server(
  { name: "manna-family-appsheet", version: "1.6.0" },
  { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS }
);

server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) =>
  withUser(extra.authInfo?.extra?.email, async () => ({ tools: await toolsFor() })));

server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
  withUser(extra.authInfo?.extra?.email, () => callTool(request.params)));

return server;
}

async function callTool(params: { name: string; arguments?: Record<string, unknown> }) {
  const { name, arguments: args } = params;
  const a = (args ?? {}) as Record<string, unknown>;

  try {
    let result: unknown;

    switch (name) {
      case "find_records":        result = await handleFindRecords(a as never); break;
      case "get_record":          result = await handleGetRecord(a as never); break;
      case "create_record":       result = await handleCreateRecord(a as never); break;
      case "update_record":       result = await handleUpdateRecord(a as never); break;
      case "delete_record":       result = await handleDeleteRecord(a as never); break;
      case "find_person":         result = await handleFindPersonTool(a as never); break;
      case "get_projects":        result = await handleGetProjects(a as never); break;
      case "create_task":         result = await handleCreateTask(a as never); break;
      case "log_time":            result = await handleLogTime(a as never); break;
      case "get_my_tasks":        result = await handleGetMyTasks(a as never); break;
      case "complete_task":       result = await handleCompleteTask(a as never); break;
      case "update_task_status":  result = await handleUpdateTaskStatus(a as never); break;
      case "add_comment":         result = await handleAddComment(a as never); break;
      case "get_task_detail":     result = await handleGetTaskDetail(a as never); break;
      case "get_pto_balance":     result = await handleGetPtoBalance(a as never); break;
      case "get_time_report":     result = await handleGetTimeReport(a as never); break;
      case "get_team_workload":   result = await handleGetTeamWorkload(a as never); break;
      case "submit_pto_request":  result = await handleSubmitPtoRequest(a as never); break;
      case "get_org_context":     result = await handleGetOrgContext(a as never); break;
      case "get_holidays":        result = await handleGetHolidays(a as never); break;
      case "get_pto_policy":      result = await handleGetPtoPolicy(a as never); break;
      case "get_calendar_events": result = await handleGetCalendarEvents(a as never); break;
      case "get_current_user":    result = await handleGetCurrentUser(); break;
      case "start_timer":         result = await handleStartTimer(a as never); break;
      case "stop_timer":          result = await handleStopTimer(a as never); break;
      case "get_daily_digest":    result = await handleGetDailyDigest(a as never); break;
      case "get_active_timer":    result = await handleGetActiveTimer(a as never); break;
      case "search_tasks":        result = await handleSearchTasks(a as never); break;
      case "get_overdue_tasks":   result = await handleGetOverdueTasks(a as never); break;
      case "reassign_task":       result = await handleReassignTask(a as never); break;
      case "approve_pto_request": result = await handleApprovePtoRequest(a as never); break;
      case "reject_pto_request":  result = await handleRejectPtoRequest(a as never); break;
      case "get_my_time_summary": result = await handleGetMyTimeSummary(a as never); break;
      case "get_weekly_digest":   result = await handleGetWeeklyDigest(a as never); break;
      case "get_missions":          result = await handleGetMissions(a as never); break;
      case "get_initiatives":       result = await handleGetInitiatives(a as never); break;
      case "get_rocks":             result = await handleGetRocks(a as never); break;
      case "get_rock_detail":       result = await handleGetRockDetail(a as never); break;
      case "get_overdue_rocks":     result = await handleGetOverdueRocks(a as never); break;
      case "create_rock":           result = await handleCreateRock(a as never); break;
      case "update_rock_status":    result = await handleUpdateRockStatus(a as never); break;
      case "get_enterprise_vision": result = await handleGetEnterpriseVision(a as never); break;
      case "list_enterprises":      result = await handleListEnterprises(); break;
      default: throw new Error(`Unknown tool: ${name}`);
    }

    if (LIST_TOOLS.has(name)) {
      // AppSheet answers an empty Find with an empty body.
      if (result === "" || result === null || result === undefined) result = [];
      if (!Array.isArray(result)) throw new Error(`Unexpected AppSheet response: ${JSON.stringify(result).slice(0, 300)}`);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: { items: result },
      };
    }
    const structured = result && typeof result === "object" && !Array.isArray(result)
      ? result as Record<string, unknown>
      : Array.isArray(result) ? { items: result } : undefined;
    return {
      content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      ...(structured && { structuredContent: structured }),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`MCP tool ${name} by ${getCurrentUserEmail() ?? "unknown"} ${error instanceof AccessDenied ? "DENIED" : "FAILED"}: ${message}`);
    return {
      content: [{ type: "text", text: error instanceof AccessDenied ? `Access denied: ${message}` : `Error: ${message}` }],
      isError: true,
    };
  }
}

// ─── Start ──────────────────────────────────────────────────────────────────

async function main() {
  if (!ACCESS_KEY) {
    console.error("❌ APPSHEET_ACCESS_KEY is not set. Create a .env file — see .env.example");
    process.exit(1);
  }
  if (IS_HTTP) {
    const { startHttpServer } = await import("./http.js");
    startHttpServer(createServer);
    return;
  }
  const transport = new StdioServerTransport();
  await createServer().connect(transport);
  console.error("✅ Manna Family AppSheet MCP Server running (v1.6.0)");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
