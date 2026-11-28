import { ADMIN1, DIRECTOR1, LIBRARY1, REVIEWER1, closeApi, http, initApi, login } from "./helpers";

/*
 * Role x endpoint matrix: every seeded account must be able to load the endpoints its own
 * dashboard calls, and must be refused the ones of other roles.
 *
 * The test only reads, so it can also run against a deployed server to catch permissions
 * that drifted in that database (e.g. a box unticked on the admin Roles page):
 *   API_URL=http://<host>/api npm run test:smoke
 */

type Account = { username: string; password: string };

const STUDENT1: Account = { username: "student1", password: "student123" };

// The permission each role's own dashboard cannot work without.
const CORE_PERMISSIONS: Record<string, string> = {
  student: "submit_thesis",
  reviewer: "review_academic",
  library_staff: "library_intake",
  director: "director_approval",
  admin: "configure_system"
};

type Case = {
  role: string;
  account: Account;
  allowed: string[];
  denied: string[];
};

const STUDENT_SELF = "/submissions/student/:self";

const MATRIX: Case[] = [
  {
    role: "student",
    account: STUDENT1,
    allowed: ["/submissions/form-schema", "/submissions/upload-limit", STUDENT_SELF, "/archive/faculties"],
    denied: ["/reviews/my-queue", "/reviews/library-queue", "/reviews/director-queue", "/admin/roles"]
  },
  {
    role: "reviewer",
    account: REVIEWER1,
    allowed: ["/reviews/my-queue", "/submissions/form-schema"],
    denied: ["/submissions/upload-limit", "/reviews/library-queue", "/reviews/director-queue", "/admin/roles"]
  },
  {
    role: "library_staff",
    account: LIBRARY1,
    allowed: ["/reviews/library-queue", "/submissions/form-schema", "/submissions"],
    denied: ["/reviews/my-queue", "/reviews/director-queue", "/submissions/upload-limit", "/admin/roles"]
  },
  {
    role: "director",
    account: DIRECTOR1,
    allowed: ["/reviews/director-queue", "/submissions/form-schema", "/submissions"],
    denied: ["/reviews/my-queue", "/reviews/library-queue", "/submissions/upload-limit", "/admin/roles"]
  },
  {
    role: "admin",
    account: ADMIN1,
    allowed: [
      "/admin/roles",
      "/reviews/admin-intake-queue",
      "/submissions/form-schema",
      "/submissions/upload-limit"
    ],
    denied: []
  }
];

describe("Role access matrix", () => {
  const sessions: Record<string, { token: string; id: string; role: string }> = {};

  beforeAll(async () => {
    await initApi();
    for (const entry of MATRIX) {
      const session = await login(entry.account.username, entry.account.password);
      sessions[entry.role] = { token: session.token, id: session.user.id, role: session.user.role };
    }
  });

  afterAll(async () => {
    await closeApi();
  });

  it("TC-ROLE-001 each demo account logs in with the role its dashboard expects", () => {
    for (const entry of MATRIX) {
      expect({ account: entry.account.username, role: sessions[entry.role].role }).toEqual({
        account: entry.account.username,
        role: entry.role
      });
    }
  });

  it("TC-ROLE-002 every role keeps the core permission of its own dashboard", async () => {
    const response = await http().get("/admin/roles").set("Authorization", `Bearer ${sessions.admin.token}`);
    expect(response.status).toBe(200);
    const byRole = new Map<string, Record<string, boolean>>(
      response.body.map((row: { role: string; permissions: Record<string, boolean> }) => [row.role, row.permissions])
    );
    const missing = Object.entries(CORE_PERMISSIONS)
      .filter(([role, permission]) => byRole.get(role)?.[permission] !== true)
      .map(([role, permission]) => `${role} -> ${permission}`);
    expect(missing).toEqual([]);
  });

  for (const entry of MATRIX) {
    it(`TC-ROLE-003 ${entry.role} can load its dashboard endpoints`, async () => {
      const { token, id } = sessions[entry.role];
      const results: string[] = [];
      for (const route of entry.allowed) {
        const url = route === STUDENT_SELF ? `/submissions/student/${id}` : route;
        const response = await http().get(url).set("Authorization", `Bearer ${token}`);
        results.push(`${response.status} GET ${route}`);
      }
      expect(results).toEqual(entry.allowed.map((route) => `200 GET ${route}`));
    });

    if (entry.denied.length) {
      it(`TC-ROLE-004 ${entry.role} is refused the endpoints of other roles`, async () => {
        const { token } = sessions[entry.role];
        const results: string[] = [];
        for (const route of entry.denied) {
          const response = await http().get(route).set("Authorization", `Bearer ${token}`);
          results.push(`${response.status} GET ${route}`);
        }
        expect(results).toEqual(entry.denied.map((route) => `403 GET ${route}`));
      });
    }
  }
});
