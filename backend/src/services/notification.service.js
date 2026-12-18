const prisma = require("../config/prisma");
const { getIo, emitToUser } = require("./socket.service");

/**
 * Send an in-app notification to a staff user (User table) and push via Socket.IO.
 */
async function notifyUser({ userId, type, title, body, link }) {
  try {
    const created = await prisma.notification.create({
      data: { userId, type, title, body, link },
    });
    emitToUser(getIo(), userId, "notification", created);
    return created;
  } catch (err) {
    console.error("Notification error:", err.message);
    return null;
  }
}

/**
 * Send an in-app notification to a student and push via Socket.IO.
 */
async function notifyStudent({ studentId, type, title, body, link }) {
  try {
    const created = await prisma.studentNotification.create({
      data: { studentId, type, title, body, link },
    });
    emitToUser(getIo(), studentId, "notification", created);
    return created;
  } catch (err) {
    console.error("Student notification error:", err.message);
    return null;
  }
}

/**
 * Notify all connected sockets of a user/student that notifications were marked read.
 */
function emitNotificationsRead(recipientId, ids = []) {
  emitToUser(getIo(), recipientId, "notifications:read", { ids });
}

/**
 * Notify all members of a project (students + faculty + mentor).
 */
async function notifyProjectTeam({ projectId, type, title, body, link, excludeStudentId }) {
  try {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      include: {
        members: true,
        faculty: { include: { user: true } },
        mentor: { include: { user: true } },
      },
    });
    if (!project) return;

    const promises = [];

    for (const m of project.members) {
      if (m.studentId !== excludeStudentId) {
        promises.push(notifyStudent({ studentId: m.studentId, type, title, body, link }));
      }
    }

    if (project.faculty?.user) {
      promises.push(notifyUser({ userId: project.faculty.userId, type, title, body, link }));
    }

    if (project.mentor?.user) {
      promises.push(notifyUser({ userId: project.mentor.userId, type, title, body, link }));
    }

    await Promise.allSettled(promises);
  } catch (err) {
    console.error("Project team notification error:", err.message);
  }
}

module.exports = {
  notifyUser,
  notifyStudent,
  notifyProjectTeam,
  emitNotificationsRead,
};
