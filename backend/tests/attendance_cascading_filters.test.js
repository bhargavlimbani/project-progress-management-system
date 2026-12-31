const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const prisma = require("../src/config/prisma");
const {
  getAttendanceHistory,
  getAttendanceReport,
  exportAttendanceReport,
} = require("../src/controllers/attendance.controller");

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    status(c) {
      this.statusCode = c;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
    },
    json(p) {
      this.body = p;
      return this;
    },
    send(b) {
      this.body = b;
      return this;
    },
  };
}

async function invokeHandler(handler, req) {
  const res = createMockRes();
  let err = null;
  await new Promise((resolve) => {
    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    res.json = (p) => {
      origJson(p);
      resolve();
      return res;
    };
    res.send = (b) => {
      origSend(b);
      resolve();
      return res;
    };
    Promise.resolve(
      handler(req, res, (e) => {
        if (e) err = e;
        resolve();
      })
    ).catch((e) => {
      err = e;
      resolve();
    });
  });
  return { res, err };
}

function buildTwoYearDataset() {
  const years = [
    { id: "ay-25", label: "2025-2026" },
    { id: "ay-26", label: "2026-2027" },
  ];
  const semesters = [];
  for (const yr of years) {
    for (let num = 1; num <= 8; num += 1) {
      semesters.push({
        id: `${yr.id}-sem-${num}`,
        number: num,
        academicYearId: yr.id,
        academicYear: { id: yr.id, label: yr.label },
      });
    }
  }
  const subjects = [
    { id: "sub-25-1", code: "CS101", name: "Programming", academicYearId: "ay-25", semesterId: "ay-25-sem-1" },
    { id: "sub-25-7", code: "CS701", name: "Capstone I", academicYearId: "ay-25", semesterId: "ay-25-sem-7" },
    { id: "sub-26-7", code: "CS701N", name: "Capstone 2026", academicYearId: "ay-26", semesterId: "ay-26-sem-7" },
  ];
  const projects = [
    { id: "proj-25-a", title: "Alpha 2025", academicYearId: "ay-25", subjectId: "sub-25-7", subject: { semesterId: "ay-25-sem-7" } },
    { id: "proj-26-b", title: "Beta 2026", academicYearId: "ay-26", subjectId: "sub-26-7", subject: { semesterId: "ay-26-sem-7" } },
  ];
  return { years, semesters, subjects, projects };
}

test("Frontend Cascading Filters: Two academic years each containing Semesters 1-8 avoid duplicates and reset dependent values", async () => {
  const helperPath = pathToFileURL(
    path.resolve(__dirname, "../../frontend/src/utils/attendanceFilters.js")
  ).href;
  const {
    getFilteredSemesters,
    formatSemesterLabel,
    getFilteredSubjects,
    getFilteredProjects,
    applyCascadingFilters,
    buildReportRequestParams,
  } = await import(helperPath);

  const { years, semesters, subjects, projects } = buildTwoYearDataset();

  // 1. Selecting All Academic Years shows all 16 semesters and disambiguates labels with year
  const allSems = getFilteredSemesters(semesters, years, "");
  assert.equal(allSems.length, 16);
  assert.equal(formatSemesterLabel(allSems[0], years, ""), "Semester 1 (2026-2027)");
  assert.equal(
    formatSemesterLabel(allSems.find((s) => s.id === "ay-25-sem-1"), years, ""),
    "Semester 1 (2025-2026)"
  );

  // 2. Selecting one academic year shows only that year's 8 unique semesters (1..8)
  const ay25Sems = getFilteredSemesters(semesters, years, "ay-25");
  assert.equal(ay25Sems.length, 8);
  assert.deepEqual(
    ay25Sems.map((s) => s.number),
    [1, 2, 3, 4, 5, 6, 7, 8]
  );
  assert.ok(ay25Sems.every((s) => s.academicYearId === "ay-25"));
  assert.equal(formatSemesterLabel(ay25Sems[0], years, "ay-25"), "Semester 1");

  // Even if duplicate rows for the same (academicYearId, number) appear, deduplication keeps only 8
  const withDup = [...semesters, { id: "dup-sem", number: 1, academicYearId: "ay-25" }];
  assert.equal(getFilteredSemesters(withDup, years, "ay-25").length, 8);

  // 3. Subjects filtered by academicYearId & semesterId
  assert.deepEqual(
    getFilteredSubjects(subjects, "ay-25", "ay-25-sem-7").map((s) => s.id),
    ["sub-25-7"]
  );
  assert.equal(getFilteredSubjects(subjects, "ay-25", "ay-25-sem-4").length, 0);

  // 4. Projects filtered by academicYearId, semesterId & subjectId
  assert.deepEqual(
    getFilteredProjects(projects, "ay-26", "ay-26-sem-7", "sub-26-7").map((p) => p.id),
    ["proj-26-b"]
  );
  assert.equal(getFilteredProjects(projects, "ay-26", "ay-25-sem-7", "").length, 0);

  // 5. Changing parent filter resets invalid dependent selections automatically
  const initial = {
    academicYearId: "ay-25",
    semesterId: "ay-25-sem-7",
    subjectId: "sub-25-7",
    projectId: "proj-25-a",
  };
  const switchedYear = applyCascadingFilters(initial, "academicYearId", "ay-26", {
    years,
    semesters,
    subjects,
    projects,
  });
  assert.equal(switchedYear.academicYearId, "ay-26");
  assert.equal(switchedYear.semesterId, "");
  assert.equal(switchedYear.subjectId, "");
  assert.equal(switchedYear.projectId, "");

  // Switching semester clears mismatched subject & project while preserving academicYearId
  const switchedSem = applyCascadingFilters(initial, "semesterId", "ay-25-sem-1", {
    years,
    semesters,
    subjects,
    projects,
  });
  assert.equal(switchedSem.academicYearId, "ay-25");
  assert.equal(switchedSem.semesterId, "ay-25-sem-1");
  assert.equal(switchedSem.subjectId, "");
  assert.equal(switchedSem.projectId, "");

  // 6. Report params helper strips empty strings consistently for preview & exports
  const built = buildReportRequestParams("daily", {
    academicYearId: "ay-25",
    semesterId: "",
    subjectId: "sub-25-7",
    projectId: "proj-25-a",
    startDate: "2026-12-01",
    endDate: "",
  });
  assert.deepEqual(built, {
    reportType: "daily",
    academicYearId: "ay-25",
    subjectId: "sub-25-7",
    projectId: "proj-25-a",
    startDate: "2026-12-01",
  });
});

test("Backend Filter Validation, Daily Project Report Filter, Export Parity & RBAC across Two Years (Semesters 1-8)", async () => {
  const origSemFind = prisma.semester.findUnique;
  const origSubFind = prisma.subject.findUnique;
  const origProjFind = prisma.project.findUnique;
  const origMemberFindMany = prisma.projectMember.findMany;
  const origAttFindMany = prisma.attendanceRecord.findMany;
  const origProjAttFindMany = prisma.projectAttendance.findMany;
  const origFacultyFind = prisma.faculty.findUnique;
  const origSettingFind = prisma.systemSetting.findMany;

  const { semesters, subjects, projects } = buildTwoYearDataset();

  try {
    prisma.systemSetting.findMany = async () => [];
    prisma.semester.findUnique = async ({ where }) =>
      semesters.find((s) => s.id === where.id) || null;
    prisma.subject.findUnique = async ({ where }) =>
      subjects.find((s) => s.id === where.id) || null;
    prisma.project.findUnique = async ({ where }) =>
      projects.find((p) => p.id === where.id) || null;

    // 1. Mismatched semester vs academicYear -> 400 on history, report preview, and export
    const badHist = await invokeHandler(getAttendanceHistory, {
      user: { id: "u-admin", role: "ADMIN" },
      query: { academicYearId: "ay-25", semesterId: "ay-26-sem-7" },
    });
    assert.equal(badHist.err?.status, 400);

    const badRep = await invokeHandler(getAttendanceReport, {
      user: { id: "u-admin", role: "ADMIN" },
      query: { reportType: "daily", academicYearId: "ay-25", subjectId: "sub-26-7" },
    });
    assert.equal(badRep.err?.status, 400);

    const badExp = await invokeHandler(exportAttendanceReport, {
      user: { id: "u-admin", role: "ADMIN" },
      query: { reportType: "daily", format: "pdf", semesterId: "ay-25-sem-7", projectId: "proj-26-b" },
    });
    assert.equal(badExp.err?.status, 400);

    // 2. Daily report preserves project membership student filtering & produces identical queries across preview, PDF, XLSX, CSV
    prisma.projectMember.findMany = async ({ where }) => {
      assert.equal(where.projectId, "proj-25-a");
      return [{ studentId: "stu-25-a" }];
    };

    const capturedDailyWheres = [];
    prisma.attendanceRecord.findMany = async ({ where }) => {
      capturedDailyWheres.push(where);
      return [
        {
          id: "rec-1",
          studentId: "stu-25-a",
          subjectId: "sub-25-7",
          date: new Date("2026-12-18T00:00:00+05:30"),
          status: "PRESENT",
          isPresent: true,
          remarks: null,
          student: { id: "stu-25-a", name: "Alice", enrollmentNumber: "E25" },
          subject: { id: "sub-25-7", code: "CS701", name: "Capstone I" },
          recordedBy: { name: "Prof. X" },
        },
      ];
    };

    const sharedQuery = {
      reportType: "daily",
      academicYearId: "ay-25",
      semesterId: "ay-25-sem-7",
      subjectId: "sub-25-7",
      projectId: "proj-25-a",
    };

    const previewRes = await invokeHandler(getAttendanceReport, {
      user: { id: "u-admin", role: "ADMIN" },
      query: sharedQuery,
    });
    assert.equal(previewRes.err, null);
    assert.equal(previewRes.res.body.rows.length, 1);

    const pdfRes = await invokeHandler(exportAttendanceReport, {
      user: { id: "u-admin", role: "ADMIN" },
      query: { ...sharedQuery, format: "pdf" },
    });
    const xlsxRes = await invokeHandler(exportAttendanceReport, {
      user: { id: "u-admin", role: "ADMIN" },
      query: { ...sharedQuery, format: "xlsx" },
    });
    const csvRes = await invokeHandler(exportAttendanceReport, {
      user: { id: "u-admin", role: "ADMIN" },
      query: { ...sharedQuery, format: "csv" },
    });

    assert.equal(pdfRes.err, null);
    assert.equal(xlsxRes.err, null);
    assert.equal(csvRes.err, null);
    assert.ok(Buffer.isBuffer(pdfRes.res.body));
    assert.ok(Buffer.isBuffer(xlsxRes.res.body));
    assert.ok(Buffer.isBuffer(csvRes.res.body));

    // Confirm all 4 calls used identical Prisma `where` filters (including project member studentId scoping)
    assert.equal(capturedDailyWheres.length, 4);
    for (const w of capturedDailyWheres) {
      assert.deepEqual(w, capturedDailyWheres[0]);
      assert.deepEqual(w.studentId, { in: ["stu-25-a"] });
      assert.equal(w.subjectId, "sub-25-7");
    }

    // 3. RBAC preserved: unassigned faculty is strictly rejected (403); student blocked from daily/other student export
    prisma.faculty.findUnique = async () => ({
      id: "fac-other",
      subjects: [{ subjectId: "sub-25-1" }],
    });
    const facOtherRes = await invokeHandler(getAttendanceReport, {
      user: { id: "u-fac-other", role: "FACULTY" },
      query: sharedQuery,
    });
    assert.equal(facOtherRes.err?.status, 403);

    const stuForbidden = await invokeHandler(exportAttendanceReport, {
      user: { id: "stu-25-a", role: "STUDENT" },
      query: { ...sharedQuery, format: "csv" },
    });
    assert.equal(stuForbidden.err?.status, 403);
  } finally {
    prisma.semester.findUnique = origSemFind;
    prisma.subject.findUnique = origSubFind;
    prisma.project.findUnique = origProjFind;
    prisma.projectMember.findMany = origMemberFindMany;
    prisma.attendanceRecord.findMany = origAttFindMany;
    prisma.projectAttendance.findMany = origProjAttFindMany;
    prisma.faculty.findUnique = origFacultyFind;
    prisma.systemSetting.findMany = origSettingFind;
  }
});
