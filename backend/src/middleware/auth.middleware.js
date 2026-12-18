const jwt = require("jsonwebtoken");
const prisma = require("../config/prisma");

/**
 * Re-verify the token subject against the live database so deactivated or
 * deleted accounts are immediately blocked from using previously minted JWTs.
 */
async function resolveActivePrincipal(payload) {
  if (!payload?.id || !payload?.role) {
    return { status: 401, message: "Invalid token payload." };
  }

  if (payload.role === "STUDENT") {
    const student = await prisma.student.findUnique({
      where: { id: payload.id },
      select: { id: true, email: true, name: true, enrollmentNumber: true, isActive: true },
    });
    if (!student) return { status: 401, message: "Account no longer exists." };
    if (!student.isActive) return { status: 403, message: "Your account has been deactivated." };
    return {
      principal: {
        id: student.id,
        email: student.email,
        role: "STUDENT",
        name: student.name,
        enrollmentNumber: student.enrollmentNumber,
      },
    };
  }

  const user = await prisma.user.findUnique({
    where: { id: payload.id },
    select: { id: true, email: true, role: true, name: true, isActive: true },
  });
  if (!user) return { status: 401, message: "Account no longer exists." };
  if (!user.isActive) return { status: 403, message: "Your account has been deactivated." };
  return {
    principal: {
      id: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
    },
  };
}

/**
 * Verify JWT access token, ensure active DB status, and attach user to req.
 */
async function authenticate(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ message: "No token provided." });
  }
  const token = header.slice(7);
  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
  } catch {
    return res.status(401).json({ message: "Invalid or expired token." });
  }

  try {
    const { status, message, principal } = await resolveActivePrincipal(payload);
    if (status) return res.status(status).json({ message });
    req.user = principal;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Role guard — pass allowed roles as arguments
 * Usage: authorize("ADMIN", "FACULTY")
 */
function authorize(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ message: "Unauthenticated." });
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ message: "Forbidden: insufficient permissions." });
    }
    next();
  };
}

/**
 * Student authentication (students use a separate table)
 */
async function authenticateStudent(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith("Bearer ")) {
    return res.status(401).json({ message: "No token provided." });
  }
  const token = header.slice(7);
  let payload;
  try {
    payload = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
  } catch {
    return res.status(401).json({ message: "Invalid or expired token." });
  }

  if (payload.role !== "STUDENT") {
    return res.status(403).json({ message: "Forbidden: student account required." });
  }

  try {
    const { status, message, principal } = await resolveActivePrincipal(payload);
    if (status) return res.status(status).json({ message });
    req.user = principal;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { authenticate, authorize, authenticateStudent, resolveActivePrincipal };
