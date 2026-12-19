import "dotenv/config";
import crypto from "node:crypto";
import prisma from "../src/lib/prisma.js";
import { generateShortCode, signPassToken } from "../src/lib/crypto.js";

const WORKSHOPS = [
  {
    slug: "ai-llm-systems",
    name: "AI & LLM Engineering",
    room: "Main Auditorium · Hall A",
    startsAt: new Date("2026-12-20T09:30:00+05:30"),
    capacity: 150,
  },
  {
    slug: "cloud-k8s-lab",
    name: "Cloud Native & Kubernetes",
    room: "Tech Block · Hall B",
    startsAt: new Date("2026-12-20T11:00:00+05:30"),
    capacity: 125,
  },
  {
    slug: "cybersec-ctf",
    name: "Cybersecurity & Live CTF",
    room: "CS Seminar Hall · Hall C",
    startsAt: new Date("2026-12-20T13:30:00+05:30"),
    capacity: 125,
  },
  {
    slug: "robotics-iot",
    name: "Embedded IoT & Robotics",
    room: "Innovation Lab · Hall D",
    startsAt: new Date("2026-12-20T15:00:00+05:30"),
    capacity: 100,
  },
];

const SAMPLE_STUDENTS = [
  { rollNo: "CS24001", name: "Aarav Sharma", department: "CSE", email: "aarav.sharma@college.edu" },
  { rollNo: "CS24002", name: "Diya Nair", department: "CSE", email: "diya.nair@college.edu" },
  { rollNo: "CS24003", name: "Rohan Verma", department: "CSE", email: "rohan.verma@college.edu" },
  { rollNo: "CS24004", name: "Ananya Iyer", department: "CSE", email: "ananya.iyer@college.edu" },
  { rollNo: "EC24011", name: "Kabir Malhotra", department: "ECE", email: "kabir.malhotra@college.edu" },
  { rollNo: "EC24012", name: "Meera Krishnan", department: "ECE", email: "meera.krishnan@college.edu" },
  { rollNo: "EC24013", name: "Vikramaditya Rao", department: "ECE", email: "vikram.rao@college.edu" },
  { rollNo: "EC24014", name: "Sneha Kulkarni", department: "ECE", email: "sneha.kulkarni@college.edu" },
  { rollNo: "IT24021", name: "Arjun Sengupta", department: "IT", email: "arjun.sengupta@college.edu" },
  { rollNo: "IT24022", name: "Priya Deshmukh", department: "IT", email: "priya.deshmukh@college.edu" },
  { rollNo: "IT24023", name: "Siddharth Menon", department: "IT", email: "siddharth.menon@college.edu" },
  { rollNo: "IT24024", name: "Ishita Chatterjee", department: "IT", email: "ishita.chatterjee@college.edu" },
  { rollNo: "EE24031", name: "Devansh Patel", department: "EEE", email: "devansh.patel@college.edu" },
  { rollNo: "EE24032", name: "Kavya Reddy", department: "EEE", email: "kavya.reddy@college.edu" },
  { rollNo: "ME24041", name: "Nikhil Joshi", department: "ME", email: "nikhil.joshi@college.edu" },
  { rollNo: "ME24042", name: "Tanvi Agarwal", department: "ME", email: "tanvi.agarwal@college.edu" },
];

async function createUniqueCode() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const code = generateShortCode();
    const exists = await prisma.pass.findUnique({ where: { code }, select: { id: true } });
    if (!exists) return code;
  }
  throw new Error("Could not generate unique short code");
}

async function main() {
  console.log("Seeding workshops...");
  const workshops = [];
  for (const w of WORKSHOPS) {
    const workshop = await prisma.workshop.upsert({
      where: { slug: w.slug },
      update: {
        name: w.name,
        room: w.room,
        startsAt: w.startsAt,
        capacity: w.capacity,
      },
      create: w,
    });
    workshops.push(workshop);
  }

  console.log(`Upserted ${workshops.length} workshops.`);

  let createdPasses = 0;
  for (let i = 0; i < SAMPLE_STUDENTS.length; i++) {
    const s = SAMPLE_STUDENTS[i];
    const student = await prisma.student.upsert({
      where: { rollNo: s.rollNo },
      update: { name: s.name, department: s.department, email: s.email },
      create: s,
    });

    const workshop = workshops[i % workshops.length];
    const existingPass = await prisma.pass.findUnique({
      where: {
        studentId_workshopId: {
          studentId: student.id,
          workshopId: workshop.id,
        },
      },
    });

    if (!existingPass) {
      const passId = `pass_${crypto.randomBytes(8).toString("hex")}`;
      const code = await createUniqueCode();
      const token = signPassToken({
        passId,
        studentId: student.id,
        workshopId: workshop.id,
      });

      await prisma.pass.create({
        data: {
          id: passId,
          code,
          studentId: student.id,
          workshopId: workshop.id,
          token,
        },
      });
      createdPasses++;
    }
  }

  console.log(`Seed complete. Created ${createdPasses} new sample passes.`);
}

main()
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
