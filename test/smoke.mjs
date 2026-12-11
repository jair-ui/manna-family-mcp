// Smoke test: runs the built HTTP server against a mock AppSheet API and checks the
// MCP lifecycle plus role-based access for an Admin and a regular User.
// Usage: npm test   (builds first). Needs no real credentials.
import http from "node:http";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const MOCK_PORT = 18901;
const MCP_PORT = 18902;
const SECRET = "smoke-test-secret";

// ─── Mock AppSheet ──────────────────────────────────────────────────────────
const PEOPLE = [
  { "Row ID": "row-admin", Email: "admin@wearemanna.org", UserName: "Ada Admin", Role: "Admin", JobTitle: "Director", PTO_Balance_Current: "10" },
  { "Row ID": "row-user", Email: "user@wearemanna.org", UserName: "Uma User", Role: "User", JobTitle: "Staff", PTO_Balance_Current: "5" },
];
const TASKS = [
  { TaskID: "T-USER", TaskName: "User task", AssigneeEmail: "row-user", CreatedBy: "admin@wearemanna.org", Status: "To Do" },
  { TaskID: "T-ADMIN", TaskName: "Admin task", AssigneeEmail: "row-admin", CreatedBy: "admin@wearemanna.org", Status: "To Do" },
];
const calls = [];

const mock = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const table = req.url.split("/tables/")[1]?.split("/")[0];
    const { Action, Properties = {}, Rows = [] } = JSON.parse(body || "{}");
    const selector = Properties.Selector ?? "";
    calls.push({ table, Action, selector, Rows });
    let out = [];
    if (Action === "Find" && table === "People") {
      const email = selector.match(/\[Email\] = "([^"]*)"/)?.[1];
      const name = selector.match(/LOWER\("([^"]*)"\)/)?.[1];
      out = PEOPLE.filter((p) => (email && p.Email === email) || (name && p.UserName.toLowerCase().includes(name.toLowerCase())));
    } else if (Action === "Find" && table === "Tasks") {
      const id = selector.match(/\[TaskID\] = "([^"]*)"/)?.[1];
      out = id ? TASKS.filter((t) => t.TaskID === id) : TASKS;
    } else if (Action !== "Find") {
      out = { Rows };
    }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(out));
  });
}).listen(MOCK_PORT);

// ─── Server under test ──────────────────────────────────────────────────────
const server = spawn(process.execPath, ["dist/index.js"], {
  env: {
    ...process.env,
    PORT: String(MCP_PORT),
    PUBLIC_URL: `http://localhost:${MCP_PORT}`,
    GOOGLE_CLIENT_ID: "test",
    GOOGLE_CLIENT_SECRET: "test",
    TOKEN_SECRET: SECRET,
    APPSHEET_ACCESS_KEY: "test",
    APPSHEET_API_BASE: `http://localhost:${MOCK_PORT}`,
  },
  stdio: ["ignore", "ignore", "pipe"],
});
let serverLog = "";
server.stderr.on("data", (d) => (serverLog += d));

function token(email) {
  const body = Buffer.from(JSON.stringify({ email, cid: "smoke", k: "access", exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url");
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}

async function connect(email, path = "/mcp") {
  const client = new Client({ name: "smoke", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${MCP_PORT}${path}`), {
    requestInit: { headers: { Authorization: `Bearer ${token(email)}` } },
  });
  await client.connect(transport);
  return client;
}

let failures = 0;
function check(label, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok || !detail ? "" : ` — ${detail}`}`);
  if (!ok) failures++;
}
const text = (r) => r.content?.[0]?.text ?? "";
const lastSelector = (table) => [...calls].reverse().find((c) => c.table === table && c.Action === "Find")?.selector ?? "";

try {
  for (let i = 0; i < 50 && !serverLog.includes("listening"); i++) await new Promise((r) => setTimeout(r, 100));

  const admin = await connect("admin@wearemanna.org");
  const user = await connect("user@wearemanna.org", "/");

  // Lifecycle and discovery
  check("server advertises tools capability", !!admin.getServerCapabilities()?.tools);
  check("server sends instructions", (admin.getInstructions() ?? "").includes("get_my_tasks"));
  const adminTools = (await admin.listTools()).tools;
  const userTools = (await user.listTools()).tools;
  check("admin sees all 43 tools", adminTools.length === 43, String(adminTools.length));
  check("user does not see admin-only tools", !userTools.some((t) => ["delete_record", "find_records", "get_team_workload", "approve_pto_request"].includes(t.name)), userTools.map((t) => t.name).join(","));
  check("user sees 35 tools", userTools.length === 35, String(userTools.length));
  check("every tool has a valid name, description and object schema", adminTools.every((t) => /^[a-zA-Z0-9_-]{1,64}$/.test(t.name) && t.description?.startsWith("Use this when") && t.inputSchema?.type === "object"));

  // Who am I
  const me = await user.callTool({ name: "get_current_user", arguments: {} });
  check("get_current_user returns role", me.structuredContent?.role === "User", text(me));

  // Personal data is limited to the caller
  const otherTasks = await user.callTool({ name: "get_my_tasks", arguments: { assignee_email: "admin@wearemanna.org" } });
  check("user cannot read another person's tasks", otherTasks.isError && text(otherTasks).includes("Access denied"), text(otherTasks));
  const ownTasks = await user.callTool({ name: "get_my_tasks", arguments: {} });
  check("user can read own tasks (structured items)", !ownTasks.isError && Array.isArray(ownTasks.structuredContent?.items), text(ownTasks));
  check("own-tasks query uses the caller's Row ID", lastSelector("Tasks").includes('"row-user"'), lastSelector("Tasks"));
  const otherPto = await user.callTool({ name: "get_pto_balance", arguments: { email: "admin@wearemanna.org" } });
  check("user cannot read another person's PTO", otherPto.isError, text(otherPto));
  const adminReadsUser = await admin.callTool({ name: "get_my_tasks", arguments: { assignee_email: "user@wearemanna.org" } });
  check("admin can read another person's tasks", !adminReadsUser.isError, text(adminReadsUser));

  // Task searches are narrowed to the caller's tasks
  await user.callTool({ name: "search_tasks", arguments: { query: "task" } });
  check("user task search is limited to own tasks", lastSelector("Tasks").includes('OR([AssigneeEmail] = "row-user"'), lastSelector("Tasks"));
  await admin.callTool({ name: "search_tasks", arguments: { query: "task" } });
  check("admin task search is not limited", !lastSelector("Tasks").includes("OR("), lastSelector("Tasks"));

  // Task changes need access to the task
  const editOther = await user.callTool({ name: "complete_task", arguments: { task_id: "T-ADMIN" } });
  check("user cannot complete someone else's task", editOther.isError, text(editOther));
  const editOwn = await user.callTool({ name: "complete_task", arguments: { task_id: "T-USER" } });
  check("user can complete own task", !editOwn.isError, text(editOwn));
  const comment = await user.callTool({ name: "add_comment", arguments: { task_id: "T-USER", comment_text: "hi" } });
  const added = calls.find((c) => c.table === "Comments" && c.Action === "Add");
  check("comments are recorded as the signed-in user", !comment.isError && added?.Rows[0]?.AddedBy === "user@wearemanna.org", text(comment));
  const spoof = await user.callTool({ name: "create_task", arguments: { task_name: "x", created_by: "admin@wearemanna.org" } });
  check("user cannot create a task as someone else", spoof.isError, text(spoof));

  // Admin-only actions
  for (const [name, args] of [["delete_record", { table: "Tasks", key_column: "TaskID", key_value: "T-ADMIN" }], ["get_team_workload", {}], ["approve_pto_request", { request_id: "PTO1" }]]) {
    const r = await user.callTool({ name, arguments: args });
    check(`user is refused ${name}`, r.isError && text(r).includes("Only Admins"), text(r));
  }
  const approve = await admin.callTool({ name: "approve_pto_request", arguments: { request_id: "PTO1" } });
  const reviewed = calls.find((c) => c.table === "PTO_Requests" && c.Action === "Edit");
  check("admin approval records the admin as reviewer", !approve.isError && reviewed?.Rows[0]?.ReviewedBy === "admin@wearemanna.org", text(approve));

  // People directory: non-admins get directory fields only
  const person = await user.callTool({ name: "find_person", arguments: { query: "Ada" } });
  const found = person.structuredContent?.items?.[0] ?? {};
  check("user sees directory fields only for others", found.Email === "admin@wearemanna.org" && !("PTO_Balance_Current" in found) && !("Role" in found), JSON.stringify(found));

  // Quotes in input can't change the AppSheet query
  await user.callTool({ name: "find_person", arguments: { query: 'x") , TRUE, ("' } });
  check("quotes in input are neutralised", !lastSelector("People").includes('x")'), lastSelector("People"));

  // Logs name the user
  await new Promise((r) => setTimeout(r, 200));
  check("request log names the user", /tools\/call get_my_tasks by user@wearemanna\.org -> 200/.test(serverLog));
  check("denials are logged", /complete_task by user@wearemanna\.org DENIED/.test(serverLog));

  await admin.close();
  await user.close();
} catch (err) {
  failures++;
  console.error("FAIL  smoke test crashed:", err);
  console.error(serverLog);
} finally {
  server.kill();
  mock.close();
}

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
