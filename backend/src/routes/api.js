import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import prisma from "../lib/prisma.js";
import {
  formatShortCode,
  generateShortCode,
  getPublicKeyBase64,
  normalizeShortCode,
  signPassToken,
  verifyPassToken,
} from "../lib/crypto.js";

const router = Router();

// --- Roster snapshot cache & single-flight coalescing ---
// Protects Postgres (Neon) when many gates auto-refresh every minute.
const ROSTER_CACHE_TTL_MS = 30_000; // Max 2 DB queries/min across all gates
const MIN_ROSTER_REQUERY_MS = 5_000; // Cooldown during rapid check-in bursts

let rosterCache = {
  payload: null, // { publicKey, generatedAt, workshops, passes }
  etag: null,
  fetchedAt: 0,
  dirty: true,
};
let rosterInFlight = null;

function markRosterDirty() {
  rosterCache.dirty = true;
}

async function getCachedRoster({ force = false } = {}) {
  const now = Date.now();
  const age = now - rosterCache.fetchedAt;

  const isFresh =
    !force &&
    rosterCache.payload &&
    ((!rosterCache.dirty && age < ROSTER_CACHE_TTL_MS) ||
      (rosterCache.dirty && age < MIN_ROSTER_REQUERY_MS));

  if (isFresh) {
    return {
      payload: rosterCache.payload,
      etag: rosterCache.etag,
      cacheStatus: "HIT",
    };
  }

  // Coalesce concurrent cold/stale requests into a single DB round-trip
  if (!rosterInFlight) {
    rosterInFlight = (async () => {
      const [workshops, passes] = await Promise.all([
        prisma.workshop.findMany({
          orderBy: { startsAt: "asc" },
          select: {
            id: true,
            slug: true,
            name: true,
            room: true,
            startsAt: true,
            capacity: true,
          },
        }),
        prisma.pass.findMany({
          orderBy: { issuedAt: "desc" },
          select: {
            id: true,
            code: true,
            studentId: true,
            workshopId: true,
            usedAt: true,
            usedByGate: true,
            student: {
              select: { name: true, rollNo: true, department: true },
            },
          },
        }),
      ]);

      const serializedPasses = passes.map((p) => ({
        id: p.id,
        code: p.code,
        studentId: p.studentId,
        studentName: p.student.name,
        rollNo: p.student.rollNo,
        department: p.student.department,
        workshopId: p.workshopId,
        usedAt: p.usedAt,
        usedByGate: p.usedByGate,
      }));

      const publicKey = getPublicKeyBase64();
      // Deterministic hash excluding generatedAt so unchanged data keeps the same ETag
      const hashInput = JSON.stringify({
        publicKey,
        workshops,
        passes: serializedPasses,
      });
      const etag = `W/"${crypto
        .createHash("sha256")
        .update(hashInput)
        .digest("base64url")
        .slice(0, 22)}"`;

      const payload = {
        publicKey,
        generatedAt: new Date().toISOString(),
        workshops,
        passes: serializedPasses,
      };

      rosterCache = {
        payload,
        etag,
        fetchedAt: Date.now(),
        dirty: false,
      };

      return { payload, etag, cacheStatus: "MISS" };
    })().finally(() => {
      rosterInFlight = null;
    });
  }

  return rosterInFlight;
}

const issuePassSchema = z.object({
  name: z.string().trim().min(2, "Student name is required").max(120),
  rollNo: z.string().trim().min(2, "Roll number is required").max(40),
  email: z.string().trim().min(1, "Email is required").email("Invalid email address"),
  department: z.string().trim().max(60).optional().or(z.literal("")),
  workshopId: z.string().trim().min(1, "Workshop is required"),
});

const checkInSchema = z
  .object({
    token: z.string().trim().min(1).optional(),
    code: z.string().trim().min(1).optional(),
    passId: z.string().trim().min(1).optional(),
    gateId: z.string().trim().min(1, "gateId is required").max(60),
    workshopId: z.string().trim().min(1, "workshopId is required"),
    scannedAt: z.string().datetime().optional(),
    clientEventId: z.string().trim().min(1).max(100).optional(),
  })
  .refine((data) => Boolean(data.token || data.code || data.passId), {
    message: "Provide token, code, or passId",
  });

const syncSchema = z.object({
  gateId: z.string().trim().min(1, "gateId is required").max(60),
  events: z
    .array(
      z.object({
        clientEventId: z.string().trim().min(1).max(100),
        passId: z.string().trim().min(1),
        workshopId: z.string().trim().min(1).optional(),
        gateId: z.string().trim().min(1).max(60).optional(),
        scannedAt: z.string().datetime(),
      })
    )
    .max(1000),
});

async function generateUniqueShortCode(db = prisma) {
  for (let attempt = 0; attempt < 15; attempt++) {
    const code = generateShortCode();
    const existing = await db.pass.findUnique({
      where: { code },
      select: { id: true },
    });
    if (!existing) return code;
  }
  throw new Error("Failed to allocate unique short code");
}

function serializePass(pass) {
  return {
    id: pass.id,
    code: pass.code,
    formattedCode: formatShortCode(pass.code),
    token: pass.token,
    studentId: pass.studentId,
    studentName: pass.student?.name,
    rollNo: pass.student?.rollNo,
    department: pass.student?.department || null,
    email: pass.student?.email || null,
    workshopId: pass.workshopId,
    workshopName: pass.workshop?.name,
    workshopRoom: pass.workshop?.room,
    issuedAt: pass.issuedAt,
    usedAt: pass.usedAt,
    usedByGate: pass.usedByGate,
  };
}

// GET /api/workshops
router.get("/workshops", async (req, res, next) => {
  try {
    const [workshops, issuedCounts, checkedInCounts, duplicateBlockedCounts] =
      await Promise.all([
        prisma.workshop.findMany({
          orderBy: { startsAt: "asc" },
        }),
        prisma.pass.groupBy({
          by: ["workshopId"],
          _count: { _all: true },
        }),
        prisma.pass.groupBy({
          by: ["workshopId"],
          where: { usedAt: { not: null } },
          _count: { _all: true },
        }),
        prisma.checkInLog.groupBy({
          by: ["workshopId"],
          where: {
            verdict: "ALREADY_USED",
            workshopId: { not: null },
          },
          _count: { _all: true },
        }),
      ]);

    const issuedMap = new Map(issuedCounts.map((r) => [r.workshopId, r._count._all]));
    const checkedInMap = new Map(
      checkedInCounts.map((r) => [r.workshopId, r._count._all])
    );
    const duplicateBlockedMap = new Map(
      duplicateBlockedCounts.map((r) => [r.workshopId, r._count._all])
    );

    const data = workshops.map((w) => {
      const issuedCount = issuedMap.get(w.id) || 0;
      const checkedInCount = checkedInMap.get(w.id) || 0;
      const remainingCount = Math.max(0, issuedCount - checkedInCount);
      const duplicateBlockedCount = duplicateBlockedMap.get(w.id) || 0;
      const seatsRemaining = Math.max(0, w.capacity - issuedCount);
      const isFull = issuedCount >= w.capacity;

      return {
        id: w.id,
        slug: w.slug,
        name: w.name,
        room: w.room,
        startsAt: w.startsAt,
        capacity: w.capacity,
        issuedCount,
        checkedInCount,
        remainingCount,
        duplicateBlockedCount,
        seatsRemaining,
        isFull,
      };
    });

    res.json({ workshops: data });
  } catch (err) {
    next(err);
  }
});

// GET /api/roster — Cached by gates for full offline operation
router.get("/roster", async (req, res, next) => {
  try {
    const force = req.query.force === "1" || req.query.force === "true";
    const { payload, etag, cacheStatus } = await getCachedRoster({ force });

    res.setHeader("ETag", etag);
    res.setHeader("X-Roster-Cache", cacheStatus);
    res.setHeader(
      "Cache-Control",
      force
        ? "no-cache"
        : "public, max-age=0, s-maxage=20, stale-while-revalidate=40"
    );

    const ifNoneMatch = req.headers["if-none-match"];
    if (!force && ifNoneMatch && ifNoneMatch.trim() === etag) {
      return res.status(304).end();
    }

    res.json(payload);
  } catch (err) {
    next(err);
  }
});

// POST /api/passes — Issue a signed QR pass + short human code
router.post("/passes", async (req, res, next) => {
  try {
    const parsed = issuePassSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message || "Invalid request payload",
        issues: parsed.error.issues,
      });
    }

    const { name, rollNo, email, department, workshopId } = parsed.data;
    const normalizedRoll = rollNo.trim().toUpperCase();
    const normalizedEmail = email.trim().toLowerCase();

    const result = await prisma.$transaction(async (tx) => {
      // Lock the workshop row so concurrent requests cannot exceed seat capacity
      const lockedWorkshops = await tx.$queryRaw`
        SELECT id, name, room, capacity
        FROM "Workshop"
        WHERE id = ${workshopId}
        FOR UPDATE
      `;
      const workshop = lockedWorkshops[0];

      if (!workshop) {
        return {
          status: 404,
          created: false,
          body: {
            success: false,
            message: "Selected workshop not found",
          },
        };
      }

      // Enforce unique roll number and unique email across all passes/students
      const conflictingStudents = await tx.student.findMany({
        where: {
          OR: [
            { rollNo: { equals: normalizedRoll, mode: "insensitive" } },
            { email: { equals: normalizedEmail, mode: "insensitive" } },
          ],
        },
        select: { id: true, rollNo: true, email: true },
      });

      const rollExists = conflictingStudents.some(
        (s) => s.rollNo.trim().toUpperCase() === normalizedRoll
      );
      const emailExists = conflictingStudents.some(
        (s) => s.email.trim().toLowerCase() === normalizedEmail
      );

      if (rollExists && emailExists) {
        return {
          status: 409,
          created: false,
          body: {
            success: false,
            code: "DUPLICATE_ROLL_AND_EMAIL",
            message: `Roll number ${normalizedRoll} and email ${normalizedEmail} are already registered for a pass.`,
          },
        };
      }

      if (rollExists) {
        return {
          status: 409,
          created: false,
          body: {
            success: false,
            code: "DUPLICATE_ROLL_NO",
            message: `Roll number ${normalizedRoll} is already registered for a pass.`,
          },
        };
      }

      if (emailExists) {
        return {
          status: 409,
          created: false,
          body: {
            success: false,
            code: "DUPLICATE_EMAIL",
            message: `Email ${normalizedEmail} is already registered for a pass.`,
          },
        };
      }

      const issuedCount = await tx.pass.count({
        where: { workshopId: workshop.id },
      });

      if (issuedCount >= workshop.capacity) {
        return {
          status: 409,
          created: false,
          body: {
            success: false,
            code: "WORKSHOP_FULL",
            message: `Workshop seats are already full for ${workshop.name} (${issuedCount}/${workshop.capacity} issued).`,
            issuedCount,
            capacity: workshop.capacity,
          },
        };
      }

      const student = await tx.student.create({
        data: {
          rollNo: normalizedRoll,
          name,
          email: normalizedEmail,
          department: department || null,
        },
      });

      const passId = `pass_${crypto.randomBytes(8).toString("hex")}`;
      const code = await generateUniqueShortCode(tx);
      const token = signPassToken({
        passId,
        studentId: student.id,
        workshopId: workshop.id,
      });

      const created = await tx.pass.create({
        data: {
          id: passId,
          code,
          studentId: student.id,
          workshopId: workshop.id,
          token,
        },
        include: { student: true, workshop: true },
      });

      return {
        status: 201,
        created: true,
        body: {
          success: true,
          alreadyIssued: false,
          pass: serializePass(created),
        },
      };
    });

    if (result.created) {
      markRosterDirty();
    }

    res.status(result.status).json(result.body);
  } catch (err) {
    if (err?.code === "P2002") {
      const target = Array.isArray(err.meta?.target)
        ? err.meta.target.join(",")
        : String(err.meta?.target || "");
      if (target.includes("rollNo")) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_ROLL_NO",
          message: "This roll number is already registered for a pass.",
        });
      }
      if (target.includes("email")) {
        return res.status(409).json({
          success: false,
          code: "DUPLICATE_EMAIL",
          message: "This email is already registered for a pass.",
        });
      }
    }
    next(err);
  }
});

// GET /api/passes — Search & list issued passes
router.get("/passes", async (req, res, next) => {
  try {
    const { workshopId, search, status } = req.query;
    const where = {};

    if (workshopId && typeof workshopId === "string" && workshopId !== "all") {
      where.workshopId = workshopId;
    }

    if (status === "used") {
      where.usedAt = { not: null };
    } else if (status === "unused") {
      where.usedAt = null;
    }

    if (search && typeof search === "string" && search.trim()) {
      const q = search.trim();
      const normalizedCode = normalizeShortCode(q);
      where.OR = [
        { code: { contains: normalizedCode || q, mode: "insensitive" } },
        { student: { name: { contains: q, mode: "insensitive" } } },
        { student: { rollNo: { contains: q, mode: "insensitive" } } },
      ];
    }

    const passes = await prisma.pass.findMany({
      where,
      orderBy: { issuedAt: "desc" },
      take: 200,
      include: { student: true, workshop: true },
    });

    res.json({ passes: passes.map(serializePass) });
  } catch (err) {
    next(err);
  }
});

// GET /api/passes/:id
router.get("/passes/:id", async (req, res, next) => {
  try {
    const pass = await prisma.pass.findUnique({
      where: { id: req.params.id },
      include: { student: true, workshop: true },
    });
    if (!pass) {
      return res.status(404).json({ success: false, message: "Pass not found" });
    }
    res.json({ pass: serializePass(pass) });
  } catch (err) {
    next(err);
  }
});

// POST /api/checkin — Atomic single-use check-in
router.post("/checkin", async (req, res, next) => {
  try {
    const parsed = checkInSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        verdict: "INVALID",
        message: parsed.error.issues[0]?.message || "Invalid check-in request",
      });
    }

    const { token, code, passId: rawPassId, gateId, workshopId, scannedAt, clientEventId } =
      parsed.data;
    const scanTime = scannedAt ? new Date(scannedAt) : new Date();

    let resolvedPassId = rawPassId || null;

    // 1. If QR token provided, verify Ed25519 signature first
    if (token) {
      const verification = verifyPassToken(token);
      if (!verification.valid) {
        await prisma.checkInLog.create({
          data: {
            gateId,
            workshopId,
            verdict: "INVALID",
            source: "ONLINE",
            scannedAt: scanTime,
            details: verification.error,
          },
        });
        return res.status(200).json({
          verdict: "INVALID",
          message: verification.error,
        });
      }
      resolvedPassId = verification.payload.passId;
    }

    // 2. Locate pass by passId or normalized short code
    let pass = null;
    if (resolvedPassId) {
      pass = await prisma.pass.findUnique({
        where: { id: resolvedPassId },
        include: { student: true, workshop: true },
      });
    } else if (code) {
      const cleanCode = normalizeShortCode(code);
      if (cleanCode.length !== 8) {
        return res.status(200).json({
          verdict: "INVALID",
          message: "Short code must be 8 characters (XXXX-XXXX)",
        });
      }
      pass = await prisma.pass.findUnique({
        where: { code: cleanCode },
        include: { student: true, workshop: true },
      });
    }

    if (!pass) {
      await prisma.checkInLog.create({
        data: {
          passCode: code ? normalizeShortCode(code) : null,
          gateId,
          workshopId,
          verdict: "INVALID",
          source: "ONLINE",
          scannedAt: scanTime,
          details: "Pass does not exist in database",
        },
      });
      return res.status(200).json({
        verdict: "INVALID",
        message: "Pass not found in roster",
      });
    }

    // 3. Check workshop match
    if (pass.workshopId !== workshopId) {
      await prisma.checkInLog.create({
        data: {
          passId: pass.id,
          passCode: pass.code,
          studentName: pass.student.name,
          workshopId,
          gateId,
          verdict: "WRONG_WORKSHOP",
          source: "ONLINE",
          scannedAt: scanTime,
          details: `Pass belongs to ${pass.workshop.name}`,
        },
      });
      return res.status(200).json({
        verdict: "WRONG_WORKSHOP",
        message: `Wrong workshop — pass is for ${pass.workshop.name} (${pass.workshop.room})`,
        pass: serializePass(pass),
      });
    }

    // 4. ATOMIC conditional mark-used (never read-then-write!)
    const updated = await prisma.pass.updateMany({
      where: {
        id: pass.id,
        usedAt: null,
      },
      data: {
        usedAt: scanTime,
        usedByGate: gateId,
      },
    });

    if (updated.count === 1) {
      markRosterDirty();
      const freshPass = {
        ...pass,
        usedAt: scanTime,
        usedByGate: gateId,
      };
      await prisma.checkInLog.create({
        data: {
          clientEventId: clientEventId || null,
          passId: pass.id,
          passCode: pass.code,
          studentName: pass.student.name,
          workshopId: pass.workshopId,
          gateId,
          verdict: "ACCEPTED",
          source: "ONLINE",
          scannedAt: scanTime,
          details: "Checked in online",
        },
      });

      return res.status(200).json({
        verdict: "ACCEPTED",
        message: "Entry allowed",
        pass: serializePass(freshPass),
      });
    }

    // count === 0: already used by an earlier scan or another gate
    const current = await prisma.pass.findUnique({
      where: { id: pass.id },
      include: { student: true, workshop: true },
    });

    await prisma.checkInLog.create({
      data: {
        clientEventId: clientEventId || null,
        passId: pass.id,
        passCode: pass.code,
        studentName: pass.student.name,
        workshopId: pass.workshopId,
        gateId,
        verdict: "ALREADY_USED",
        source: "ONLINE",
        scannedAt: scanTime,
        details: `Previously used at ${current?.usedByGate || "unknown"} on ${current?.usedAt?.toISOString() || "unknown"}`,
      },
    });

    return res.status(200).json({
      verdict: "ALREADY_USED",
      message: `Pass already used at ${current?.usedByGate || "another gate"}`,
      usedAt: current?.usedAt,
      usedByGate: current?.usedByGate,
      pass: current ? serializePass(current) : serializePass(pass),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/sync — Batch sync offline check-in events in scannedAt order
router.post("/sync", async (req, res, next) => {
  try {
    const parsed = syncSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        message: parsed.error.issues[0]?.message || "Invalid sync payload",
      });
    }

    const { gateId: defaultGateId, events } = parsed.data;
    const sortedEvents = [...events].sort(
      (a, b) => new Date(a.scannedAt).getTime() - new Date(b.scannedAt).getTime()
    );

    const results = [];

    for (const ev of sortedEvents) {
      const eventGateId = ev.gateId || defaultGateId;
      const scanTime = new Date(ev.scannedAt);

      // Idempotency: if this exact clientEventId was already processed, return stored result
      const existingLog = await prisma.checkInLog.findUnique({
        where: { clientEventId: ev.clientEventId },
      });

      if (existingLog) {
        results.push({
          clientEventId: ev.clientEventId,
          passId: ev.passId,
          verdict: existingLog.verdict,
          duplicateEvent: true,
          message: existingLog.details || "Already synced earlier",
        });
        continue;
      }

      const pass = await prisma.pass.findUnique({
        where: { id: ev.passId },
        include: { student: true, workshop: true },
      });

      if (!pass) {
        await prisma.checkInLog.create({
          data: {
            clientEventId: ev.clientEventId,
            passId: ev.passId,
            workshopId: ev.workshopId || null,
            gateId: eventGateId,
            verdict: "INVALID",
            source: "OFFLINE_SYNC",
            scannedAt: scanTime,
            details: "Pass not found during offline sync",
          },
        });
        results.push({
          clientEventId: ev.clientEventId,
          passId: ev.passId,
          verdict: "INVALID",
          message: "Pass not found in database",
        });
        continue;
      }

      if (ev.workshopId && pass.workshopId !== ev.workshopId) {
        await prisma.checkInLog.create({
          data: {
            clientEventId: ev.clientEventId,
            passId: pass.id,
            passCode: pass.code,
            studentName: pass.student.name,
            workshopId: ev.workshopId,
            gateId: eventGateId,
            verdict: "WRONG_WORKSHOP",
            source: "OFFLINE_SYNC",
            scannedAt: scanTime,
            details: `Pass belongs to ${pass.workshop.name}`,
          },
        });
        results.push({
          clientEventId: ev.clientEventId,
          passId: pass.id,
          studentName: pass.student.name,
          rollNo: pass.student.rollNo,
          verdict: "WRONG_WORKSHOP",
          message: `Wrong workshop (${pass.workshop.name})`,
        });
        continue;
      }

      // Atomic conditional mark-used
      const updated = await prisma.pass.updateMany({
        where: {
          id: pass.id,
          usedAt: null,
        },
        data: {
          usedAt: scanTime,
          usedByGate: eventGateId,
        },
      });

      if (updated.count === 1) {
        markRosterDirty();
        await prisma.checkInLog.create({
          data: {
            clientEventId: ev.clientEventId,
            passId: pass.id,
            passCode: pass.code,
            studentName: pass.student.name,
            workshopId: pass.workshopId,
            gateId: eventGateId,
            verdict: "ACCEPTED",
            source: "OFFLINE_SYNC",
            scannedAt: scanTime,
            details: "Synced from offline queue",
          },
        });
        results.push({
          clientEventId: ev.clientEventId,
          passId: pass.id,
          studentName: pass.student.name,
          rollNo: pass.student.rollNo,
          verdict: "ACCEPTED",
          usedAt: scanTime.toISOString(),
          usedByGate: eventGateId,
          message: "Synced and marked used",
        });
      } else {
        const current = await prisma.pass.findUnique({
          where: { id: pass.id },
          select: { usedAt: true, usedByGate: true },
        });

        await prisma.checkInLog.create({
          data: {
            clientEventId: ev.clientEventId,
            passId: pass.id,
            passCode: pass.code,
            studentName: pass.student.name,
            workshopId: pass.workshopId,
            gateId: eventGateId,
            verdict: "ALREADY_USED",
            source: "OFFLINE_SYNC",
            scannedAt: scanTime,
            details: `Conflict: already used at ${current?.usedByGate || "another gate"} on ${current?.usedAt?.toISOString() || "unknown"}`,
          },
        });

        results.push({
          clientEventId: ev.clientEventId,
          passId: pass.id,
          studentName: pass.student.name,
          rollNo: pass.student.rollNo,
          verdict: "ALREADY_USED",
          usedAt: current?.usedAt?.toISOString() || null,
          usedByGate: current?.usedByGate || null,
          message: `Conflict: already checked in at ${current?.usedByGate || "another gate"}`,
        });
      }
    }

    res.json({
      syncedAt: new Date().toISOString(),
      results,
    });
  } catch (err) {
    next(err);
  }
});

// GET /api/logs — Recent check-in & sync audit logs
router.get("/logs", async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const { workshopId } = req.query;
    const where = {};
    if (workshopId && typeof workshopId === "string" && workshopId !== "all") {
      where.workshopId = workshopId;
    }
    const logs = await prisma.checkInLog.findMany({
      where,
      orderBy: { processedAt: "desc" },
      take: limit,
    });
    res.json({ logs });
  } catch (err) {
    next(err);
  }
});

export default router;
