// Respaldo automático de PDFs del Portal Maestros a Google Drive.
// ---------------------------------------------------------------
// Qué hace: cada vez que un maestro o un alumno sube un PDF al portal
// (Storage, ruta alumnos/{teacherId}/{studentId}/{archivo}), esta
// función hace UNA COPIA en el Google Drive de ese maestro, en la
// carpeta "Gecatech – Respaldo / <curso> / <alumno>".
//
// El respaldo es OPCIONAL: si el maestro no conectó su Drive, la
// función termina en silencio y el archivo sigue guardado y visible
// en el portal (Firebase Storage). Un fallo del respaldo NUNCA afecta
// la subida original (que ya terminó) ni lo que se ve en el portal.
//
// Alcance de Drive: solo 'drive.file' (la app solo puede ver y crear
// archivos que ella misma creó). Es el permiso mínimo necesario.
//
// Configuración (nunca hay secretos en este archivo ni en el repo):
//   firebase functions:config:set drive.client_id="..." drive.client_secret="..."
// El client_id y el client_secret son del cliente de OAuth creado solo
// para Drive en Google Cloud Console (ver README.md). También se puede
// guardar el secreto en Secret Manager y leerlo desde ahí; aquí se lee
// functions.config() por simplicidad.

const functions = require("firebase-functions");
const admin = require("firebase-admin");
const { google } = require("googleapis");
const { Readable } = require("stream");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();

// ¿La persona que llama es gestora? La gestora vive en managers/{uid}
// (mismo patrón que admins/{uid}): solo el dueño la nombra con el botón
// "Hacer gestor" del portal. Se usa en las funciones de cuentas, que la
// gestora también puede hacer; las demás funciones siguen pidiendo ser
// administrador y no cambian.
async function isManagerUid(uid) {
  if (!uid) return false;
  const s = await db.collection("managers").doc(uid).get();
  return s.exists;
}

const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const BACKUP_ROOT_NAME = "Gecatech – Respaldo";

function driveConfig() {
  const cfg = functions.config().drive || {};
  return { clientId: cfg.client_id || "", clientSecret: cfg.client_secret || "" };
}

function driveClient(refreshToken) {
  const { clientId, clientSecret } = driveConfig();
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials({ refresh_token: refreshToken });
  return google.drive({ version: "v3", auth: oauth2 });
}

// Busca una carpeta por nombre dentro de otra (o en la raíz con parentId "root").
async function findFolder(drive, name, parentId) {
  const safe = name.replace(/'/g, "\\'");
  const res = await drive.files.list({
    q: `name = '${safe}' and mimeType = 'application/vnd.google-apps.folder' and '${parentId}' in parents and trashed = false`,
    fields: "files(id, name)",
    pageSize: 1,
    spaces: "drive",
  });
  const files = res.data.files || [];
  return files.length ? files[0].id : null;
}

async function ensureFolder(drive, name, parentId) {
  const existing = await findFolder(drive, name, parentId);
  if (existing) return existing;
  const res = await drive.files.create({
    resource: { name, mimeType: "application/vnd.google-apps.folder", parents: [parentId] },
    fields: "id",
  });
  return res.data.id;
}

// Carpeta raíz del respaldo ("Gecatech – Respaldo"). Su id se guarda en
// driveConnections/{teacherId}.rootFolderId para no buscarla cada vez.
// Si el maestro la borró en Drive, se crea de nuevo.
async function ensureRootFolderId(drive, teacherId, conn) {
  const connRef = db.collection("driveConnections").doc(teacherId);
  if (conn.rootFolderId) {
    try {
      await drive.files.get({ fileId: conn.rootFolderId, fields: "id" });
      return conn.rootFolderId;
    } catch (e) {
      console.log("[drive-backup] La carpeta raíz guardada ya no existe; se crea de nuevo.");
    }
  }
  const existing = await findFolder(drive, BACKUP_ROOT_NAME, "root");
  const rootId = existing || (await drive.files.create({
    resource: { name: BACKUP_ROOT_NAME, mimeType: "application/vnd.google-apps.folder", parents: ["root"] },
    fields: "id",
  })).data.id;
  await connRef.set({ rootFolderId: rootId }, { merge: true });
  return rootId;
}

// Lee la caché de carpetas de un maestro: driveFolders/{teacherId} tiene
// un mapa anidado folders[courseId].id y folders[courseId].students[studentId].id.
async function getCachedFolders(teacherId, courseId, studentId) {
  const doc = await db.collection("driveFolders").doc(teacherId).get();
  if (!doc.exists) return { course: null, student: null };
  const folders = doc.data().folders || {};
  const course = folders[courseId] || {};
  const student = (course.students || {})[studentId] || {};
  return { course: course.id || null, student: student.id || null };
}

async function cacheFolders(teacherId, courseId, studentId, courseFolderId, studentFolderId) {
  const updates = {};
  if (courseFolderId) updates[`folders.${courseId}.id`] = courseFolderId;
  if (studentFolderId) updates[`folders.${courseId}.students.${studentId}.id`] = studentFolderId;
  if (!Object.keys(updates).length) return;
  await db.collection("driveFolders").doc(teacherId).set(updates, { merge: true });
}

// Marca el resultado del respaldo en el documento de metadatos del
// archivo (students/{studentId}/docs/{docId}, buscado por su path).
// Si el archivo no tiene entrada de documento (p. ej. un comprobante
// de pago), no hay nada que marcar y no es un error.
async function markDriveBackupDoc(studentId, name, fields) {
  try {
    const q = await db.collection("students").doc(studentId).collection("docs").where("path", "==", name).limit(1).get();
    if (!q.empty) await q.docs[0].ref.update(fields);
  } catch (e) {
    console.log(`[drive-backup] No se pudo marcar el documento ${name}: ${e.message}`);
  }
}

// Copia un archivo de Storage a Drive (ayudante compartido v42.46).
// Lo usan el disparador onFinalize (backupDocToDrive) y el reintento
// manual (retryDriveBackup): exactamente el mismo código, mismas
// carpetas ("Gecatech – Respaldo / <curso> / <alumno>") y mismas
// marcas. Devuelve { ok:true, driveFileId } o { ok:false, error }.
// Nunca lanza: un fallo del respaldo no afecta la subida original
// (que ya terminó) ni lo que se ve en el portal.
async function runDriveBackup(name, contentType) {
  const parts = name.split("/");
  const teacherId = parts[1];
  const studentId = parts[2];
  const fileName = parts.slice(3).join("/");

  // Sin conexión de Drive, no hay nada que copiar: no es un error, el
  // respaldo es opcional y el archivo ya está en el portal. Para el
  // reintento manual sí se devuelve el motivo, para mostrarlo.
  const connSnap = await db.collection("driveConnections").doc(teacherId).get();
  if (!connSnap.exists) {
    console.log(`[drive-backup] Sin conexión de Drive para el maestro ${teacherId}; se omite la copia de ${name}.`);
    return { ok: false, skipped: true, error: "Drive no está conectado. Conéctalo en Mi cuenta → Conexiones de Google." };
  }
  const conn = connSnap.data();
  if (!conn.refreshToken) {
    console.log(`[drive-backup] Conexión de Drive sin token para ${teacherId}; se omite la copia.`);
    return { ok: false, skipped: true, error: "La conexión de Drive no tiene permiso guardado. Desconecta y vuelve a conectar Drive." };
  }
  if (!driveConfig().clientId) {
    console.log("[drive-backup] Falta la configuración drive.client_id en el servidor; se omite la copia.");
    return { ok: false, skipped: true, error: "Falta la configuración de Drive en el servidor. Avísale al administrador." };
  }

  // Nombres para las carpetas: nombre del alumno y nombre del curso.
  let studentName = studentId;
  let courseName = "Sin curso";
  let courseId = "";
  try {
    const stSnap = await db.collection("students").doc(studentId).get();
    if (stSnap.exists) {
      const st = stSnap.data();
      studentName = st.name || studentId;
      courseId = st.courseId || "";
      if (courseId) {
        const cSnap = await db.collection("courses").doc(courseId).get();
        if (cSnap.exists) courseName = cSnap.data().name || courseId;
      }
    }
  } catch (e) {
    console.log(`[drive-backup] No se pudieron leer los datos del alumno ${studentId}: ${e.message}`);
  }
  // Clave estable para la caché de carpetas cuando no hay curso asociado
  // (un segmento vacío no es válido como ruta de campo en Firestore).
  if (!courseId) courseId = "sin-curso";

  const drive = driveClient(conn.refreshToken);
  const mark = (fields) => markDriveBackupDoc(studentId, name, fields);

  const copyOnce = async () => {
    const rootId = await ensureRootFolderId(drive, teacherId, conn);
    const cached = await getCachedFolders(teacherId, courseId, studentId);
    let courseFolderId = cached.course;
    let studentFolderId = cached.student;
    if (!courseFolderId) {
      courseFolderId = await ensureFolder(drive, courseName, rootId);
      await cacheFolders(teacherId, courseId, null, courseFolderId, null);
    }
    if (!studentFolderId) {
      studentFolderId = await ensureFolder(drive, studentName, courseFolderId);
      await cacheFolders(teacherId, courseId, studentId, null, studentFolderId);
    }
    // Evita duplicados: si ya existe un archivo con el mismo nombre en la
    // carpeta del alumno, se borra antes de subir la copia nueva.
    const dup = await drive.files.list({
      q: `name = '${fileName.replace(/'/g, "\\'")}' and '${studentFolderId}' in parents and trashed = false`,
      fields: "files(id)",
      spaces: "drive",
    });
    for (const f of (dup.data.files || [])) {
      await drive.files.delete({ fileId: f.id });
    }
    const bucket = admin.storage().bucket();
    const [buf] = await bucket.file(name).download();
    const res = await drive.files.create({
      resource: { name: fileName, parents: [studentFolderId] },
      media: { mimeType: contentType || "application/pdf", body: Readable.from(buf) },
      fields: "id",
    });
    return res.data.id;
  };

  try {
    const fileId = await copyOnce();
    await mark({
      driveBackedUp: true,
      driveFileId: fileId,
      driveBackedUpAt: admin.firestore.FieldValue.serverTimestamp(),
      driveBackupError: admin.firestore.FieldValue.delete(),
    });
    console.log(`[drive-backup] Copiado a Drive: ${name} -> ${fileId}`);
    return { ok: true, driveFileId: fileId };
  } catch (e) {
    const msg = (e && e.message) || "Error desconocido";
    console.error(`[drive-backup] Falló la copia de ${name}: ${msg}`);
    // Si la carpeta guardada ya no existe (el maestro la borró en Drive),
    // se limpia la caché y se intenta una sola vez con carpetas nuevas.
    if (e && (e.code === 404 || /not ?found/i.test(msg))) {
      try {
        await db.collection("driveFolders").doc(teacherId).update({
          [`folders.${courseId}`]: admin.firestore.FieldValue.delete(),
        });
        const fileId = await copyOnce();
        await mark({
          driveBackedUp: true,
          driveFileId: fileId,
          driveBackedUpAt: admin.firestore.FieldValue.serverTimestamp(),
          driveBackupError: admin.firestore.FieldValue.delete(),
        });
        console.log(`[drive-backup] Copiado a Drive tras recrear carpetas: ${name} -> ${fileId}`);
        return { ok: true, driveFileId: fileId };
      } catch (e2) {
        console.error(`[drive-backup] Reintento fallido para ${name}: ${e2.message || e2}`);
      }
    }
    await mark({ driveBackedUp: false, driveBackupError: String(msg).slice(0, 200) });
    return { ok: false, error: String(msg).slice(0, 200) };
  }
}

// Copia un archivo de Storage a Drive. Se dispara sola al terminar cada
// subida (onFinalize). Solo actúa sobre la ruta alumnos/{teacherId}/{studentId}/...
// v42.46: la copia vive en runDriveBackup (mismo código que el reintento manual).
async function backupDocToDriveHandler(object) {
  const name = (object && object.name) || "";
  if (!name.startsWith("alumnos/")) return null;
  const parts = name.split("/");
  if (parts.length < 4) return null;
  try {
    await runDriveBackup(name, object.contentType || "application/pdf");
  } catch (e) {
    // Nunca se lanza el error: la subida original ya terminó bien.
    console.error(`[drive-backup] Error inesperado al respaldar ${name}: ${(e && e.message) || e}`);
  }
  return null;
}
exports.backupDocToDrive = functions.storage.object().onFinalize(backupDocToDriveHandler);

// ---------- Reintento manual del respaldo a Drive (v42.46) ----------
// Un documento ya subido no se copia solo cuando el respaldo falló
// (p. ej. el token de Drive estaba caducado: Google responde
// invalid_grant y el archivo nunca llega a Drive, aunque la subida al
// portal se ve exitosa). Esta callable vuelve a intentar la copia con
// el token actual, usando exactamente el mismo código que el
// disparador (runDriveBackup). Solo el maestro dueño del alumno o el
// administrador; la gestora NO.
async function retryDriveBackupHandler(data, context) {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const d = (data && typeof data === "object") ? data : {};
  let name = "";
  let inputStudentId = "";
  if (typeof d.path === "string" && d.path.trim()) {
    // Archivo sin entrada de documento (p. ej. un comprobante de pago).
    name = d.path.trim();
  } else {
    const studentId = typeof d.studentId === "string" ? d.studentId.trim() : "";
    const docId = typeof d.docId === "string" ? d.docId.trim() : "";
    if (!studentId || !docId) {
      throw new functions.https.HttpsError("invalid-argument", "Falta el alumno o el documento.");
    }
    inputStudentId = studentId;
    const docSnap = await db.collection("students").doc(studentId).collection("docs").doc(docId).get();
    if (!docSnap.exists) {
      throw new functions.https.HttpsError("not-found", "Ese documento no existe.");
    }
    const doc = docSnap.data() || {};
    name = typeof doc.path === "string" ? doc.path.trim() : "";
    if (!name) {
      throw new functions.https.HttpsError("invalid-argument", "Ese documento no tiene archivo guardado.");
    }
  }
  // La ruta debe ser un archivo del portal: alumnos/{teacherId}/{studentId}/...
  if (!name.startsWith("alumnos/")) {
    throw new functions.https.HttpsError("invalid-argument", "Esa ruta no es un documento del portal.");
  }
  const parts = name.split("/");
  if (parts.length < 4 || !parts[1] || !parts[2]) {
    throw new functions.https.HttpsError("invalid-argument", "Esa ruta no es un documento del portal.");
  }
  const pathTeacherId = parts[1];
  const studentId = parts[2];
  if (inputStudentId && inputStudentId !== studentId) {
    throw new functions.https.HttpsError("invalid-argument", "Ese documento no pertenece a ese alumno.");
  }
  // Autorización: solo el maestro dueño del alumno o el administrador.
  // La gestora NO puede reintentarlo (no se consulta managers/).
  const stSnap = await db.collection("students").doc(studentId).get();
  if (!stSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const st = stSnap.data() || {};
  const callerUid = context.auth.uid;
  const isTeacher = st.teacherId === callerUid;
  if (pathTeacherId !== st.teacherId) {
    throw new functions.https.HttpsError("invalid-argument", "Esa ruta no pertenece a ese alumno.");
  }
  let isAdmin = false;
  if (!isTeacher) {
    const adminSnap = await db.collection("admins").doc(callerUid).get();
    isAdmin = adminSnap.exists;
  }
  if (!isTeacher && !isAdmin) {
    throw new functions.https.HttpsError("permission-denied", "Solo el maestro del alumno o el administrador puede reintentar el respaldo.");
  }
  // Tipo de contenido: se lee de Storage si se puede; si no, PDF.
  // Si el archivo ya no está en el portal, la copia fallará y quedará
  // marcada con el motivo (la misma marca que usa el disparador).
  let contentType = "application/pdf";
  try {
    const [md] = await admin.storage().bucket().file(name).getMetadata();
    if (md && md.contentType) contentType = md.contentType;
  } catch (e) {
    // Se deja el valor por defecto; copyOnce dirá si el archivo falta.
  }
  const res = await runDriveBackup(name, contentType);
  return { ok: !!res.ok, driveFileId: res.driveFileId || null, error: res.error || null };
}
exports.retryDriveBackup = functions.https.onCall(retryDriveBackupHandler);

// ---------- Verificación de comprobantes con Google Vision (v42.7) ----------
// Cuando un alumno sube su comprobante (alumnos/{teacherId}/{studentId}/comprobante_...),
// esta función lo lee con Vision (TEXT_DETECTION) y marca en el pago si
// el monto y la fecha de la foto cuadran con lo que el alumno escribió.
// NUNCA se rechaza nada solo: el maestro sigue confirmando o rechazando
// con su estado de cuenta. Una foto editada con los números correctos NO
// se detecta: el maestro sigue siendo el filtro real.
// Costo: primeras 1,000 unidades/mes gratis; ~280 comprobantes/mes → $0.
// Publicación: habilitar vision.googleapis.com (la cuenta de servicio de
// las funciones ya tiene Editor por ser la de App Engine; si Vision
// devuelve PERMISSION_DENIED, hay que darle el rol "Vision API User").
// Los PDF no se leen (la API síncrona de Vision solo acepta imágenes):
// se marcan "revisar a mano".

const VISION_RECEIPT_KEYWORDS = [
  "transferencia", "spei", "clabe", "folio", "banco", "referencia",
  "beneficiario", "cuenta", "pago", "monto", "importe", "operacion",
  "movimiento", "deposito", "comprobante", "interbancaria", "rastreo",
  "concepto", "ordenante", "destino",
];

// Quita acentos y pasa a minúsculas para comparar el texto del OCR.
function visionNormText(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

// Meses en español (nombre completo o abreviatura, sin acentos) -> número.
const VISION_MONTHS = {
  ene: 1, enero: 1, feb: 2, febrero: 2, mar: 3, marzo: 3, abr: 4, abril: 4,
  may: 5, mayo: 5, jun: 6, junio: 6, jul: 7, julio: 7, ago: 8, agosto: 8,
  sep: 9, sept: 9, septiembre: 9, setiembre: 9, oct: 10, octubre: 10,
  nov: 11, noviembre: 11, dic: 12, diciembre: 12,
};

// Extrae del texto de Vision los montos (números con 2 decimales) y las
// fechas (dd/mm/aaaa, aaaa-mm-dd o "24 de noviembre de 2026"), y dice si
// el texto parece un comprobante de transferencia. Función pura (sin
// Firestore ni red) para poder probarla en Node.
function parseReceiptText(text) {
  const raw = String(text || "");
  const norm = visionNormText(raw);
  const amounts = [];
  // El (?!\d) evita leer "11.20" dentro de "11.2026" (fecha con puntos).
  const amountRe = /\$?\s*(\d[\d,]*\.\d{2})(?!\d)/g;
  let m;
  while ((m = amountRe.exec(raw)) !== null) {
    const v = parseFloat(m[1].replace(/,/g, ""));
    if (isFinite(v) && v > 0) amounts.push(v);
  }
  const dates = [];
  const pushDate = (y, mo, d) => {
    y = Number(y); mo = Number(mo); d = Number(d);
    if (y < 100) y += 2000;
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return;
    dates.push(String(y).padStart(4, "0") + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0"));
  };
  // El lookbehind evita leer "26-11-24" dentro de "2026-11-24".
  const dmyRe = /(?<![\d-])(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/g;
  while ((m = dmyRe.exec(raw)) !== null) pushDate(m[3], m[2], m[1]);
  const ymdRe = /(?<!\d)(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?!\d)/g;
  while ((m = ymdRe.exec(raw)) !== null) pushDate(m[1], m[2], m[3]);
  const monthNames = Object.keys(VISION_MONTHS).join("|");
  const namedRe = new RegExp("(\\d{1,2})\\s*(?:de\\s*)?(" + monthNames + ")(?:\\s*de\\s*)?(\\d{2,4})", "g");
  while ((m = namedRe.exec(norm)) !== null) pushDate(m[3], VISION_MONTHS[m[2]], m[1]);
  let keywordHits = 0;
  for (const kw of VISION_RECEIPT_KEYWORDS) if (norm.includes(kw)) keywordHits++;
  return {
    amounts: [...new Set(amounts)],
    dates: [...new Set(dates)],
    looksLikeReceipt: keywordHits >= 1,
    textLength: raw.trim().length,
  };
}

// Decide la marca de Vision a partir del texto leído y de lo que el
// alumno escribió (monto y fecha de la transferencia). Función pura.
// status: 'coincide' | 'no-coincide' | 'no-legible'.
function visionCheckForPayment(text, expectedAmount, expectedDate) {
  const parsed = parseReceiptText(text);
  if (parsed.textLength < 10) {
    return { status: "no-legible", reason: "sin-texto", amountFound: null, dateFound: null, looksLikeReceipt: false };
  }
  const amountFound = parsed.amounts.find(a => Math.abs(a - Number(expectedAmount)) < 0.005) ?? null;
  const dateFound = parsed.dates.includes(String(expectedDate || "").slice(0, 10)) ? String(expectedDate).slice(0, 10) : null;
  if (parsed.looksLikeReceipt && amountFound !== null && dateFound !== null) {
    return { status: "coincide", reason: "", amountFound, dateFound, looksLikeReceipt: true };
  }
  return { status: "no-coincide", reason: "", amountFound, dateFound, looksLikeReceipt: parsed.looksLikeReceipt };
}

let visionClientCache = null;
function getVisionClient() {
  if (visionClientCache) return visionClientCache;
  // require perezoso: así cargar este archivo en pruebas no necesita el
  // paquete (solo el trigger lo usa). El despliegue lo instala desde
  // package.json.
  const vision = require("@google-cloud/vision");
  visionClientCache = new vision.ImageAnnotatorClient();
  return visionClientCache;
}

// Ruta de un comprobante de diplomado (v42.55):
// diplomados/{teacherId}/{studentId}/{ts}_{archivo}. Las tareas van
// bajo diplomados/.../tareas/ (5 partes) y no entran. Pura.
function diplomaReceiptPathParts(name) {
  const parts = String(name || "").split("/");
  if (parts.length !== 4 || parts[0] !== "diplomados" || !parts[1] || !parts[2] || !parts[3]) return null;
  return { teacherId: parts[1], studentId: parts[2] };
}
// Ruta de un comprobante de curso:
// alumnos/{teacherId}/{studentId}/comprobante_... Pura.
function courseReceiptPathParts(name) {
  const parts = String(name || "").split("/");
  if (parts.length !== 4 || parts[0] !== "alumnos" || !parts[3].startsWith("comprobante_")) return null;
  return { teacherId: parts[1], studentId: parts[2] };
}
// Busca el documento de pago de un comprobante por su receiptPath:
// en la ficha del alumno (curso) o en sus inscripciones de diplomado
// con ese maestro (diplomado, v42.55). Sin collectionGroup: se listan
// las inscripciones del alumno (pocas) y se busca en cada una, así
// no hace falta índice nuevo. Devuelve {ref, payment} o null.
async function findReceiptPayment(name) {
  const course = courseReceiptPathParts(name);
  if (course) {
    const q = await db.collection("students").doc(course.studentId).collection("payments").where("receiptPath", "==", name).limit(1).get();
    return q.empty ? null : { ref: q.docs[0].ref, payment: q.docs[0].data() || {} };
  }
  const diploma = diplomaReceiptPathParts(name);
  if (diploma) {
    const enr = await db.collection("diplomaEnrollments").where("studentId", "==", diploma.studentId).get();
    for (const doc of enr.docs) {
      if ((doc.data() || {}).teacherId !== diploma.teacherId) continue;
      const q = await doc.ref.collection("payments").where("receiptPath", "==", name).limit(1).get();
      if (!q.empty) return { ref: q.docs[0].ref, payment: q.docs[0].data() || {} };
    }
  }
  return null;
}

// Trigger de Storage: al subir un comprobante (de curso o, desde
// v42.55, de diplomado) se lee con Vision y se marca el pago. Es
// ASÍNCRONO: la subida del alumno ya terminó y el pago se crea
// después (el portal sube el archivo y luego crea el pago), así que
// la búsqueda del pago se reintenta unas veces antes de rendirse.
// Si no hay pago o Vision falla, no se marca nada y el maestro
// revisa como siempre. La marca nunca confirma el pago.
exports.verifyReceiptVision = functions.storage.object().onFinalize(async (object) => {
  const name = object.name || "";
  if (!courseReceiptPathParts(name) && !diplomaReceiptPathParts(name)) return null;
  let found = null;
  for (let attempt = 0; attempt < 4 && !found; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, 5000));
    try {
      found = await findReceiptPayment(name);
    } catch (e) {
      console.error("[verifyReceiptVision] No se pudo buscar el pago de " + name + ": " + ((e && e.message) || e));
      return null;
    }
  }
  if (!found) {
    console.log("[verifyReceiptVision] Sin pago para " + name + "; no se marca nada.");
    return null;
  }
  const paymentRef = found.ref;
  const payment = found.payment;
  if (payment.visionCheck && payment.visionCheck.status) return null; // Ya revisado.
  const isPdf = (object.contentType || "") === "application/pdf" || /\.pdf$/i.test(name);
  if (isPdf) {
    try {
      await paymentRef.update({ visionCheck: { status: "no-legible", reason: "pdf", amountFound: null, dateFound: null, looksLikeReceipt: false, checkedAt: admin.firestore.FieldValue.serverTimestamp() } });
    } catch (e) {
      console.error("[verifyReceiptVision] No se pudo marcar el PDF " + name + ": " + ((e && e.message) || e));
    }
    return null;
  }
  try {
    const [buf] = await admin.storage().bucket().file(name).download();
    const client = getVisionClient();
    const [res] = await client.textDetection({ image: { content: buf } });
    const text = (res && res.fullTextAnnotation && res.fullTextAnnotation.text)
      || (res && res.textAnnotations && res.textAnnotations[0] && res.textAnnotations[0].description) || "";
    // Curso: receiptDate; diplomado: date. Mismo criterio de marca.
    const expectedDate = String(payment.receiptDate || payment.date || "").slice(0, 10);
    const check = visionCheckForPayment(text, Number(payment.amount) || 0, expectedDate);
    await paymentRef.update({ visionCheck: { ...check, checkedAt: admin.firestore.FieldValue.serverTimestamp() } });
    console.log("[verifyReceiptVision] " + name + " -> " + check.status);
  } catch (e) {
    // Vision falló (formato no soportado, API caída, sin permiso): no se
    // marca nada y el maestro revisa como siempre. Nunca se lanza el
    // error: la subida original ya terminó bien.
    console.error("[verifyReceiptVision] Falló la revisión de " + name + ": " + ((e && e.message) || e));
  }
  return null;
});

// Intercambia el código de autorización que el portal recibe de Google
// (flujo popup con redirect_uri postmessage) por un token permanente
// (refresh token) y lo guarda en driveConnections/{uid}.
// Solo el maestro autenticado puede llamar a esta función.
exports.exchangeDriveCode = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const code = data && typeof data.code === "string" ? data.code.trim() : "";
  if (!code) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el código de autorización de Google.");
  }
  const { clientId, clientSecret } = driveConfig();
  if (!clientId || !clientSecret) {
    throw new functions.https.HttpsError("failed-precondition", "La conexión con Drive aún no está configurada en el servidor.");
  }
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret, "postmessage");
  let tokens;
  try {
    ({ tokens } = await oauth2.getToken(code));
  } catch (e) {
    throw new functions.https.HttpsError("invalid-argument", "Google no aceptó el código de autorización. Intenta conectar de nuevo.");
  }
  // Google solo devuelve el refresh token cuando el maestro acepta el
  // permiso por primera vez (el portal pide consentimiento siempre).
  if (!tokens.refresh_token) {
    throw new functions.https.HttpsError("failed-precondition", "Google no devolvió un permiso permanente. Quita el acceso al portal en tu cuenta de Google y vuelve a conectar.");
  }
  oauth2.setCredentials(tokens);
  let email = "";
  try {
    const drive = google.drive({ version: "v3", auth: oauth2 });
    const about = await drive.about.get({ fields: "user(emailAddress)" });
    email = (about.data.user && about.data.user.emailAddress) || "";
  } catch (e) {
    console.log(`[drive-backup] No se pudo leer el correo de la cuenta de Drive: ${e.message}`);
  }
  await db.collection("driveConnections").doc(context.auth.uid).set({
    refreshToken: tokens.refresh_token,
    email,
    connectedAt: admin.firestore.FieldValue.serverTimestamp(),
    rootFolderId: null,
  }, { merge: true });
  return { email, connected: true };
});

// Desconecta el Drive del maestro: revoca el permiso en Google (si se
// puede) y borra la conexión guardada. Las copias que ya están en su
// Drive NO se borran: son sus archivos.
exports.disconnectDrive = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const ref = db.collection("driveConnections").doc(context.auth.uid);
  const snap = await ref.get();
  if (snap.exists && snap.data().refreshToken) {
    try {
      await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "token=" + encodeURIComponent(snap.data().refreshToken),
      });
    } catch (e) {
      console.log(`[drive-backup] No se pudo revocar el token en Google (la conexión se borra igual): ${e.message}`);
    }
  }
  await ref.delete();
  return { connected: false };
});

// Genera una contraseña temporal aleatoria (14 caracteres, sin
// caracteres ambiguos como 0/O o 1/l, para poder dictarla por teléfono).
function generateTempPassword() {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(14);
  let out = "";
  for (const b of bytes) out += alphabet[b % alphabet.length];
  return out;
}

// Restablece la contraseña de un maestro (solo admin). Genera una
// contraseña temporal en el servidor, la pone con el Admin SDK y marca
// el perfil para que el maestro la cambie al entrar (mustChangePassword).
// Devuelve la temporal UNA VEZ para que el portal se la muestre al admin
// y este se la pase al maestro. La temporal NUNCA se guarda en Firestore
// ni se registra en logs: el admin no ve la contraseña propia del maestro,
// solo esta temporal.
exports.resetTeacherPassword = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const adminSnap = await db.collection("admins").doc(context.auth.uid).get();
  if (!adminSnap.exists) {
    throw new functions.https.HttpsError("permission-denied", "Solo el administrador puede restablecer contraseñas.");
  }
  const uid = data && typeof data.uid === "string" ? data.uid.trim() : "";
  if (!uid) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el maestro.");
  }
  const teacherRef = db.collection("teachers").doc(uid);
  const teacherSnap = await teacherRef.get();
  if (!teacherSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese maestro no existe.");
  }
  const tempPassword = generateTempPassword();
  try {
    await admin.auth().updateUser(uid, { password: tempPassword });
    // La contraseña cambió: se cierran también las sesiones que ya
    // estaban abiertas con la contraseña anterior.
    await admin.auth().revokeRefreshTokens(uid);
  } catch (e) {
    throw new functions.https.HttpsError("not-found", "No se pudo cambiar la contraseña de esa cuenta: " + (e.message || e.code || e));
  }
  await teacherRef.update({ mustChangePassword: true });
  return { tempPassword };
});

// Cambia el correo de un maestro (solo admin). Actualiza JUNTOS la
// cuenta de acceso en Auth (el correo con el que el maestro entra) y
// su ficha en teachers/{uid} (de donde el portal saca el correo en la
// lista y en las demás secciones), para que todo quede actualizado en
// un solo guardado. El correo nuevo debe tener formato válido y no
// pertenecer a otra cuenta. Se marca emailVerified en true porque el
// cambio lo hizo el admin (el maestro no recibe correo de verificación
// y sigue entrando con su misma contraseña). Si la cuenta de Auth ya
// tenía ese correo pero la ficha no, solo se sincroniza la ficha.
// Ninguna contraseña se escribe jamás en Firestore.
exports.updateTeacherEmail = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const adminSnap = await db.collection("admins").doc(context.auth.uid).get();
  if (!adminSnap.exists) {
    throw new functions.https.HttpsError("permission-denied", "Solo el administrador puede cambiar correos.");
  }
  const uid = data && typeof data.uid === "string" ? data.uid.trim() : "";
  if (!uid) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el maestro.");
  }
  const newEmail = data && typeof data.newEmail === "string" ? data.newEmail.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
    throw new functions.https.HttpsError("invalid-argument", "Escribe un correo válido.");
  }
  const teacherRef = db.collection("teachers").doc(uid);
  const teacherSnap = await teacherRef.get();
  if (!teacherSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese maestro no existe.");
  }
  const currentEmail = (teacherSnap.data().email || "").trim();
  if (currentEmail === newEmail) {
    throw new functions.https.HttpsError("invalid-argument", "Ese ya es el correo del maestro.");
  }
  let existing = null;
  try {
    existing = await admin.auth().getUserByEmail(newEmail);
  } catch (e) {
    if (e.code !== "auth/user-not-found") {
      throw new functions.https.HttpsError("internal", "No se pudo verificar el correo: " + (e.message || e.code || e));
    }
  }
  if (existing && existing.uid !== uid) {
    throw new functions.https.HttpsError("already-exists", "Ese correo ya está en uso por otra cuenta.");
  }
  try {
    await admin.auth().updateUser(uid, { email: newEmail, emailVerified: true });
  } catch (e) {
    throw new functions.https.HttpsError("internal", "No se pudo cambiar el correo de esa cuenta: " + (e.message || e.code || e));
  }
  await teacherRef.update({ email: newEmail });
  return { ok: true };
});

// Da o quita el acceso de administrador a un maestro. SOLO el dueño del
// portal (Anghelo, UID K8wtJKKNkkg1Pv9bmBxxlgdpdSG3) puede llamarla:
// ningún otro administrador tiene esta opción. Crear admins/{uid} es lo
// que convierte a un maestro en administrador (ver loadAdminFlag en el
// cliente); aquí también se actualiza el rol de la ficha para que la
// lista muestre "Admin". El cliente nunca escribe en /admins (las reglas
// lo prohíben: allow write if false), así que ningún maestro puede darse
// admin solo.
// LEGADO (v8): el portal YA NO llama a esta función — el botón "Hacer
// admin" se quitó y lo reemplazó el rol de gestora, que el dueño asigna
// escribiendo directo en Firestore (ver el botón "Hacer gestor" en el
// cliente y /managers en firestore.rules). La función se queda desplegada
// pero sin uso porque la puerta IAM de Cloud Functions 1ª gen no acepta
// tokens de Firebase ID: ningún enlace user: ni domain: la deja llamar
// desde el portal (solo allUsers serviría, y la política de la
// organización lo bloquea). No borrar sin revisar antes si algo más la usa.
exports.setTeacherAdmin = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  // Solo el dueño del portal puede cambiar administradores, aunque haya
  // otros administradores.
  if (context.auth.uid !== "K8wtJKKNkkg1Pv9bmBxxlgdpdSG3") {
    throw new functions.https.HttpsError("permission-denied", "Solo el dueño del portal puede cambiar administradores.");
  }
  const uid = data && typeof data.uid === "string" ? data.uid.trim() : "";
  if (!uid) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el maestro.");
  }
  const makeAdmin = !!(data && data.makeAdmin);
  if (!makeAdmin && uid === context.auth.uid) {
    throw new functions.https.HttpsError("invalid-argument", "No puedes quitarte tu propio acceso de administrador.");
  }
  const teacherRef = db.collection("teachers").doc(uid);
  const teacherSnap = await teacherRef.get();
  if (!teacherSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese maestro no existe.");
  }
  if (makeAdmin) {
    await db.collection("admins").doc(uid).set({ grantedBy: context.auth.uid, grantedAt: admin.firestore.FieldValue.serverTimestamp() });
    await teacherRef.update({ role: "admin" });
  } else {
    await db.collection("admins").doc(uid).delete();
    await teacherRef.update({ role: "teacher" });
  }
  return { ok: true };
});

// Restablece la contraseña de un alumno (solo admin). Recibe el id del
// documento del alumno, resuelve su uid de Auth desde la ficha, genera una
// contraseña temporal en el servidor, la pone con el Admin SDK y marca la
// ficha para que el alumno la cambie al entrar (mustChangePassword).
// Devuelve la temporal UNA VEZ para que el portal se la muestre al admin
// y este se la pase al alumno. La temporal NUNCA se guarda en Firestore
// ni se registra en logs: el admin no ve la contraseña propia del alumno,
// solo esta temporal.
exports.resetStudentPassword = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const adminSnap = await db.collection("admins").doc(context.auth.uid).get();
  if (!adminSnap.exists) {
    throw new functions.https.HttpsError("permission-denied", "Solo el administrador puede restablecer contraseñas.");
  }
  const studentId = data && typeof data.studentId === "string" ? data.studentId.trim() : "";
  if (!studentId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el alumno.");
  }
  const studentRef = db.collection("students").doc(studentId);
  const studentSnap = await studentRef.get();
  if (!studentSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const authUid = studentSnap.data().authUid || "";
  if (!authUid) {
    throw new functions.https.HttpsError("failed-precondition", "Ese alumno aún no tiene cuenta de acceso.");
  }
  const tempPassword = generateTempPassword();
  try {
    await admin.auth().updateUser(authUid, { password: tempPassword });
    // La contraseña cambió: se cierran también las sesiones que ya
    // estaban abiertas con la contraseña anterior.
    await admin.auth().revokeRefreshTokens(authUid);
  } catch (e) {
    throw new functions.https.HttpsError("not-found", "No se pudo cambiar la contraseña de esa cuenta: " + (e.message || e.code || e));
  }
  await studentRef.update({ mustChangePassword: true });
  return { tempPassword };
});

// Vincula una cuenta de acceso que YA EXISTE a la ficha de un alumno.
// Caso típico: una maestra que también es alumna (por ejemplo, Eribet
// es maestra de Recursos Humanos y alumna de Ingeniería Industrial).
// Su correo ya tiene cuenta en Auth, así que "Crear cuenta" falla con
// auth/email-already-in-use; aquí no se crea nada nuevo, se vincula su
// cuenta actual a la ficha (authUid + accountEmail), y entra a los dos
// portales con el mismo correo y la misma contraseña. Solo el admin o
// el maestro dueño del alumno. Devuelve {uid, email, isTeacher} para
// que la UI avise cuando esa cuenta también es de maestra.
exports.linkStudentAccount = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const studentId = data && typeof data.studentId === "string" ? data.studentId.trim() : "";
  if (!studentId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el alumno.");
  }
  const email = data && typeof data.email === "string" ? data.email.trim().toLowerCase() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new functions.https.HttpsError("invalid-argument", "Escribe un correo válido.");
  }
  const studentRef = db.collection("students").doc(studentId);
  const studentSnap = await studentRef.get();
  if (!studentSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const st = studentSnap.data() || {};
  const callerUid = context.auth.uid;
  const adminSnap = await db.collection("admins").doc(callerUid).get();
  const managerSnap = await db.collection("managers").doc(callerUid).get();
  if (!adminSnap.exists && !managerSnap.exists && st.teacherId !== callerUid) {
    throw new functions.https.HttpsError("permission-denied", "Solo el administrador, la gestora o el maestro de este alumno puede vincular su cuenta.");
  }
  if (st.authUid) {
    throw new functions.https.HttpsError("already-exists", "Este alumno ya tiene cuenta vinculada; quita el acceso primero.");
  }
  let user = null;
  try {
    user = await admin.auth().getUserByEmail(email);
  } catch (e) {
    if (e.code === "auth/user-not-found") {
      throw new functions.https.HttpsError("not-found", "No existe una cuenta con ese correo.");
    }
    throw new functions.https.HttpsError("internal", "No se pudo buscar la cuenta: " + (e.message || e.code || e));
  }
  const teacherSnap = await db.collection("teachers").doc(user.uid).get();
  await studentRef.update({
    authUid: user.uid,
    accountEmail: email,
    linkedAt: admin.firestore.FieldValue.serverTimestamp(),
    linkedBy: callerUid,
  });
  return { uid: user.uid, email, isTeacher: teacherSnap.exists };
});

// Conexión persistente de Google Classroom (pestaña Classroom del portal).
// ----------------------------------------------------------------------
// Igual que el respaldo de Drive: el portal recibe un código de Google
// (flujo popup con redirect_uri postmessage) y estas funciones lo cambian
// por un permiso permanente (refresh token), que se guarda en
// classroomConnections/{uid}. Solo las Cloud Functions (Admin SDK) leen
// o escriben ahí: el portal nunca ve el refresh token NI el token de
// acceso. Con el permiso guardado, el servidor renueva el token de
// acceso por su cuenta (y el portal solo pide que se renueve con
// getClassroomToken antes de reintentar por el proxy), así la conexión
// de Classroom sobrevive al recargar la página sin que ningún token
// vivo llegue jamás al navegador.
//
// Configuración (nunca hay secretos en este archivo ni en el repo):
//   firebase functions:config:set classroom.client_id="..." classroom.client_secret="..."
// El client_id y el client_secret son del cliente de OAuth "Portal
// Maestros – Classroom" creado en Google Cloud Console (ver README.md).

function classroomConfig() {
  const cfg = functions.config().classroom || {};
  return { clientId: cfg.client_id || "", clientSecret: cfg.client_secret || "" };
}

// Llama al endpoint de tokens de Google. Si Google rechaza la petición,
// el error incluye el código (por ejemplo "invalid_grant: ...") para
// poder distinguir un permiso revocado de un fallo temporal.
async function googleTokenRequest(params) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    const msg = ((data && data.error) || `error ${res.status}`) + (data && data.error_description ? ": " + data.error_description : "");
    throw new Error(msg);
  }
  return data;
}

// Cambia el código de autorización del portal por un permiso permanente
// y lo guarda en classroomConnections/{uid}. Solo el maestro autenticado
// puede llamar a esta función.
exports.exchangeClassroomCode = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const code = data && typeof data.code === "string" ? data.code.trim() : "";
  if (!code) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el código de autorización de Google.");
  }
  const { clientId, clientSecret } = classroomConfig();
  if (!clientId || !clientSecret) {
    throw new functions.https.HttpsError("failed-precondition", "La conexión con Classroom aún no está configurada en el servidor.");
  }
  let tokens;
  try {
    tokens = await googleTokenRequest({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: "postmessage",
    });
  } catch (e) {
    throw new functions.https.HttpsError("invalid-argument", "Google no aceptó el código de autorización. Intenta conectar de nuevo.");
  }
  // Google solo devuelve el refresh token cuando el maestro acepta el
  // permiso por primera vez (el portal pide consentimiento siempre).
  if (!tokens.refresh_token) {
    throw new functions.https.HttpsError("failed-precondition", "Google no devolvió un permiso permanente. Quita el acceso al portal en tu cuenta de Google y vuelve a conectar.");
  }
  // El correo guardado es el de la cuenta de Google que se conectó,
  // leído de su perfil de Classroom — NO el correo de Firebase, que
  // puede ser otro (una maestra puede entrar al portal con un correo y
  // conectar Classroom con otro). Igual que exchangeDriveCode lee el
  // correo real con drive.about.get.
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials(tokens);
  let email = "";
  try {
    const classroom = google.classroom({ version: "v1", auth: oauth2 });
    const profile = await classroom.userProfiles.get({ userId: "me" });
    email = (profile.data && profile.data.emailAddress) || "";
  } catch (e) {
    console.log(`[classroom] No se pudo leer el correo de la cuenta de Classroom: ${e.message}`);
  }
  await db.collection("classroomConnections").doc(context.auth.uid).set({
    refreshToken: tokens.refresh_token,
    email,
    connectedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  // El token de acceso NUNCA se devuelve al navegador: solo el servidor
  // lo usa (classroomProxy y las lecturas de material/tareas).
  return { connected: true, email };
});

// Caché del token de acceso de Classroom en memoria (por instancia):
// el token dura 1 hora en Google; renovarlo en CADA llamada (una ida y
// vuelta a Google por llamada) es lo que hacía lentas las lecturas de
// Classroom — countPendingGrading hace decenas de llamadas seguidas y
// cada una renovaba el token. La entrada se guarda con el refresh token
// que la generó y su caducidad (con 60 s de margen): en cada llamada se
// sigue leyendo classroomConnections/{uid} (barato) para comprobar que
// la conexión sigue existiendo y que el permiso no cambió; solo la
// renovación en Google se salta cuando el token guardado sigue vigente.
// Ante un 401 se fuerza la renovación (forceRefresh) y ante una
// desconexión se borra la entrada, así que un token viejo nunca se
// reutiliza después de desconectar o de revocar el permiso.
const classroomTokenCache = new Map(); // uid -> { refreshToken, token, expiresAt }
async function getClassroomAccessToken(uid, forceRefresh) {
  const ref = db.collection("classroomConnections").doc(uid);
  const snap = await ref.get();
  if (!snap.exists || !snap.data().refreshToken) {
    classroomTokenCache.delete(uid);
    return null;
  }
  const refreshToken = snap.data().refreshToken;
  if (!forceRefresh) {
    const cached = classroomTokenCache.get(uid);
    if (cached && cached.refreshToken === refreshToken && cached.expiresAt > Date.now()) {
      return cached.token;
    }
  }
  const { clientId, clientSecret } = classroomConfig();
  if (!clientId || !clientSecret) {
    throw new functions.https.HttpsError("failed-precondition", "La conexión con Classroom aún no está configurada en el servidor.");
  }
  let tokens;
  try {
    tokens = await googleTokenRequest({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
  } catch (e) {
    const msg = (e && e.message) || "";
    // Permiso revocado o inválido (invalid_grant): la conexión ya no
    // sirve; se borra para que el portal pida conectar de nuevo. Un
    // fallo temporal (red, Google caído) NO borra la conexión.
    if (/invalid_grant/i.test(msg)) {
      console.log(`[classroom] El permiso guardado ya no sirve, se borra la conexión: ${msg}`);
      await ref.delete();
      classroomTokenCache.delete(uid);
      return null;
    }
    // Un fallo distinto (red, Google, configuración) se registra: antes
    // era invisible y el portal solo mostraba un error genérico.
    console.error(`[classroom] No se pudo renovar el token de ${uid}: ${msg}`);
    throw new functions.https.HttpsError("internal", "No se pudo renovar la conexión con Google Classroom. Intenta de nuevo.");
  }
  classroomTokenCache.set(uid, {
    refreshToken,
    token: tokens.access_token,
    expiresAt: Date.now() + Math.max(0, (tokens.expires_in || 3600) - 60) * 1000,
  });
  return tokens.access_token;
}

// Renueva el token de acceso en EL SERVIDOR usando el permiso guardado
// y devuelve {connected:true, email}: el correo de la cuenta de Google
// conectada, leído del documento guardado (classroomConnections/{uid}),
// para que el portal muestre "Conectado como ..." también al recargar
// (ese correo solo volvía de exchangeClassroomCode). El correo es la
// propia cuenta conectada del maestro, no un dato sensible. El token de
// acceso NUNCA sale del servidor: el portal llama aquí solo para forzar
// la renovación antes de reintentar por el proxy (classroomProxy), que
// es quien habla con Google con ese token. Si no hay conexión guardada,
// devuelve {connected:false} (no es un error: el portal muestra el
// botón de conectar).
exports.getClassroomToken = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const accessToken = await getClassroomAccessToken(context.auth.uid);
  if (!accessToken) {
    return { connected: false };
  }
  const connRef = db.collection("classroomConnections").doc(context.auth.uid);
  const connSnap = await connRef.get();
  let email = (connSnap.exists && connSnap.data().email) || "";
  // v42.45: si el correo guardado está vacío (conexiones de antes de que
  // se guardara, o cuando leer el perfil falló al conectar), se intenta
  // completarlo con el perfil de Classroom y se guarda, como ya hace
  // exchangeClassroomCode al conectar.
  if (!email) {
    try {
      const profRes = await fetch("https://classroom.googleapis.com/v1/userProfiles/me", {
        headers: { Authorization: "Bearer " + accessToken },
      });
      if (profRes.ok) {
        const prof = await profRes.json();
        email = (prof && prof.emailAddress) || "";
        if (email) await connRef.set({ email }, { merge: true });
      }
    } catch (e) {
      console.log(`[classroom] No se pudo completar el correo de la conexión: ${e.message}`);
    }
  }
  // v42.45: permisos reales del token (tokeninfo) para que el portal
  // muestre si el permiso de calificar está concedido.
  const scopes = await classroomTokenScopes(accessToken);
  return { connected: true, email, scopes };
});

// Proxy de la API de Classroom: el portal llama a esta función y el
// servidor llama a Google. Así el navegador nunca habla directo con
// classroom.googleapis.com (esas llamadas fallan en el navegador con
// "Failed to fetch") y el token de acceso nunca sale del servidor.
// Solo se permiten rutas de cursos (/courses o /courses/...) y los
// métodos GET, POST, PATCH y DELETE. Devuelve siempre
// {status, data}: el portal decide qué mostrar según el status (401:
// sesión caducada; 403: faltan permisos, hay que reconectar).
// Rutas y métodos que el portal de maestros usa de verdad a través de
// classroomProxy (ver la lista de llamadas en el HTML de maestros).
// Devuelve la ruta decodificada y validada, o null si no está permitida.
const CLASSROOM_PROXY_ROUTES = [
  { method: "GET", re: /^\/courses$/ },
  { method: "GET", re: /^\/courses\/[^/]+\/courseWork$/ },
  { method: "POST", re: /^\/courses\/[^/]+\/courseWork$/ },
  { method: "GET", re: /^\/courses\/[^/]+\/courseWork\/[^/]+\/studentSubmissions$/ },
  { method: "PATCH", re: /^\/courses\/[^/]+\/courseWork\/[^/]+\/studentSubmissions\/[^/]+$/ },
  { method: "POST", re: /^\/courses\/[^/]+\/courseWork\/[^/]+\/studentSubmissions\/[^/]+:return$/ },
  { method: "GET", re: /^\/courses\/[^/]+\/(students|teachers|topics|announcements|courseWorkMaterials)$/ },
  { method: "POST", re: /^\/courses\/[^/]+\/announcements$/ },
  { method: "POST", re: /^\/courses\/[^/]+\/courseWorkMaterials$/ },
  { method: "POST", re: /^\/courses\/[^/]+\/topics$/ },
];
function classroomProxyPath(method, rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath || "");
  } catch (e) {
    return null;
  }
  const pathPart = decoded.split("?")[0];
  const segments = pathPart.split("/").slice(1);
  if (!decoded.startsWith("/courses") || decoded.includes("\\") || segments.some(s => s === "" || s === "." || s === "..")) {
    return null;
  }
  if (!CLASSROOM_PROXY_ROUTES.some(r => r.method === method && r.re.test(pathPart))) {
    return null;
  }
  return decoded;
}

exports.classroomProxy = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const path = data && typeof data.path === "string" ? data.path : "";
  const method = data && typeof data.method === "string" ? data.method.toUpperCase() : "GET";
  const body = data && data.body && typeof data.body === "object" ? data.body : null;
  // Solo maestros, admin o gestora: antes bastaba con estar autenticado,
  // así que cualquier usuario con sesión (incluido un alumno) podía usar
  // el proxy para hablar con Classroom. El token que se usa sigue siendo
  // el propio del que llama, así que esta es la primera puerta; la
  // segunda es la conexión de Classroom guardada.
  const [pxAdminSnap, pxManagerSnap, pxTeacherSnap] = await Promise.all([
    db.collection("admins").doc(context.auth.uid).get(),
    db.collection("managers").doc(context.auth.uid).get(),
    db.collection("teachers").doc(context.auth.uid).get(),
  ]);
  if (!pxAdminSnap.exists && !pxManagerSnap.exists && !pxTeacherSnap.exists) {
    throw new functions.https.HttpsError("permission-denied", "Solo un maestro, el administrador o la gestora puede usar Classroom desde el portal.");
  }
  // Lista cerrada de rutas y métodos que el portal usa de verdad
  // (revisión de seguridad 27 nov 2026): la validación anterior
  // aceptaba cualquier /courses/... con GET/POST/PATCH/DELETE, incluido
  // /courses/../userProfiles/me. DELETE no se usa nunca y queda fuera.
  // classroomProxyPath decodifica primero para que %2e, %2f o %5c no
  // escondan un recorrido, y rechaza cualquier segmento vacío, "." ,
  // ".." o con barra invertida. La ruta que se manda a Google es la
  // decodificada y ya validada, no la original.
  const decodedPath = classroomProxyPath(method, path);
  if (!decodedPath) {
    throw new functions.https.HttpsError("invalid-argument", "Ruta o método de Classroom no permitido.");
  }
  const callOnce = async (accessToken) => {
    const res = await fetch("https://classroom.googleapis.com/v1" + decodedPath, {
      method,
      headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" },
      body: body && method !== "GET" && method !== "DELETE" ? JSON.stringify(body) : undefined,
    });
    let payload = {};
    const text = await res.text();
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (e) {
        payload = { error: text.slice(0, 500) };
      }
    }
    return { status: res.status, data: payload };
  };
  const token = await getClassroomAccessToken(context.auth.uid);
  if (!token) {
    return { status: 401, data: null, connected: false };
  }
  let effectiveToken = token;
  let out = await callOnce(token);
  if (out.status === 401) {
    // El token ya no sirve: se pide uno nuevo y se reintenta una sola vez.
    const token2 = await getClassroomAccessToken(context.auth.uid, true);
    if (token2) {
      effectiveToken = token2;
      out = await callOnce(token2);
    }
  }
  // Crear tema (v42.41): si Classroom responde 403, se pregunta a
  // tokeninfo si el token trae classroom.topics. needsReconnect=true
  // significa "falta el permiso: desconecta y vuelve a conectar";
  // needsReconnect=false significa "el permiso sí está, la creación
  // fue rechazada por otro motivo"; null si no se pudo comprobar.
  // Solo se comprueba para POST /courses/{id}/topics: el resto de
  // escrituras ya tiene su propio manejo en el cliente.
  if (out.status === 403 && method === "POST" && /^\/courses\/[^/]+\/topics$/.test(decodedPath.split("?")[0])) {
    out.needsReconnect = await classroomTokenHasTopicsScope(effectiveToken);
  }
  return out;
});

// Material de clase para el portal de alumnos: devuelve los temas y los
// materiales (courseWorkMaterials) del curso de Google Classroom del
// alumno, para mostrarlos agrupados por tema en su tarjeta de curso.
// Solo puede llamarla el propio alumno, su maestro, el administrador o
// la gestora. NUNCA devuelve calificaciones, entregas ni lista de
// alumnos: solo se piden los endpoints de temas y materiales. El
// material SÍ se filtra por materia en el servidor (hallazgo 2): el
// alumno ve solo desde la materia en la que entró, hacia adelante
// hasta la materia actual del curso, más el Material general; el
// documento Temario siempre se oculta. El temario y la semana actual
// se leen de courses/{id}/private/config y NUNCA se devuelven: la
// respuesta no lleva temario ni números de semana. Las grabaciones
// también se filtran por ingreso (eso sigue en el portal).
// Sin Classroom enlazado o sin conexión del maestro NO es un error:
// devuelve connected:false con el motivo, para que el portal muestre
// el mensaje que corresponde.
// El ID que aparece en la URL web de Classroom (classroom.google.com/c/...)
// es el ID numérico del curso codificado en base64 (p. ej.
// ODY5NzIyNzA1NTA0 = 869722705504). Se normaliza al número directo
// porque es el formato que la API documenta. OJO (v42.28, 7 dic 2026):
// las lecturas ya usaban este normalizador y funcionaban; las
// escrituras (inscribir alumno y comprobar el aula al adoptarla)
// mandaban el segmento base64 sin normalizar y la API devolvía 404
// CourseNotFound aunque el curso existía (caso real: Miss Adriana,
// 902362571312). Por eso addStudentToClassroom y createClassroomCourse
// normalizan el ID antes de llamar a la API. Si el ID ya es numérico se
// usa tal cual; si no se puede decodificar a un número, se devuelve el
// ID original sin cambios.
function normalizeClassroomCourseId(rawId) {
  const id = String(rawId || "").trim();
  if (!id || /^\d+$/.test(id)) return id;
  try {
    const b64 = id.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    if (/^\d+$/.test(decoded)) return decoded;
  } catch (e) { /* se devuelve el ID original */ }
  return id;
}

// ---------- Filtrado de material por materia (hallazgo 2) ----------
// El alumno NUNCA lee el temario (syllabus): vive en
// courses/{id}/private/config y el portal del alumno ya no filtra en
// el cliente (antes lo hacía con materialFilterFor). El filtrado vive
// aquí, en el servidor, con la MISMA lógica que tenía el cliente (misma
// derivación que el portal de maestros: buildWeekCalendar con WEEK_PLAN,
// entryWeek1Based, classifyMaterialModule y materialFilterFor en el HTML
// de maestros): visible = módulos desde el de entrada del alumno (su
// fecha de inicio contra el inicio del curso) hasta el módulo actual
// del curso, más el "Material general". El documento "Temario" siempre
// se oculta. Sin temario o sin fecha de ingreso definible no se filtra
// nada (se muestra todo como antes, salvo el Temario).
// La semana actual del curso se calcula SOLA por fecha
// (materialAutoWeekIdx: semana 1 = los 7 días desde el inicio del
// curso, +1 cada 7 días, con tope en el total de semanas); el maestro
// solo la corrige a mano con courses/{id}/private/config .manualWeek
// (vacío = automática). Los valores viejos de currentClass ya no
// deciden la semana. La respuesta lleva la semana actual del alumno
// (currentWeek 1-based, totalWeeks y weekSource: "auto" o "manual")
// para que el portal la muestre ("Vas en la semana N"; el total de
// semanas nunca se pinta al alumno, regla del 12 dic 2026), pero
// NUNCA el temario.
// El calendario de semanas es el mismo que usa createStudentPayment
// (buildPaymentWeekCalendar): la misma derivación que buildWeekCalendar
// del portal de maestros.
function materialNormTopicName(s) {
  return String(s == null ? "" : s).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}
function materialModuleTitlesOf(calendar) {
  const out = [];
  (Array.isArray(calendar) ? calendar : []).forEach(wk => { const t = (wk && wk.module) || ""; if (t && !out.includes(t)) out.push(t); });
  return out;
}
function materialModuleIndexOfWeek(calendar, weekIdx0) {
  if (!Array.isArray(calendar) || !calendar.length || weekIdx0 == null || weekIdx0 < 0) return null;
  const wk = calendar[Math.min(weekIdx0, calendar.length - 1)];
  if (!wk) return null;
  return materialModuleTitlesOf(calendar).indexOf(wk.module || "");
}
// Semana actual AUTOMÁTICA (índice 0-based) desde la fecha de inicio
// del curso y la fecha de hoy: semana 1 = los 7 días desde el inicio;
// +1 cada 7 días; tope = total de semanas del curso. Hoy antes del
// inicio -> 0. Sin fecha de inicio o sin temario -> null. Función pura,
// espejo de autoWeekIdx del portal de maestros; misma cuenta que las
// semanas pagables (paymentParseYMD es UTC, igual que las fechas de
// clase).
function materialAutoWeekIdx(courseStart, todayYMD, totalWeeks) {
  if (!totalWeeks || totalWeeks <= 0) return null;
  const csMs = paymentParseYMD(String(courseStart || "").slice(0, 10));
  if (csMs == null) return null;
  const tMs = paymentParseYMD(String(todayYMD || "").slice(0, 10));
  if (tMs == null) return null;
  if (tMs < csMs) return 0;
  const idx = Math.floor((tMs - csMs) / (7 * 24 * 60 * 60 * 1000));
  return idx >= totalWeeks ? totalWeeks - 1 : idx;
}
// Semana efectiva del curso (índice 0-based): la corrección manual
// (manualWeek de private/config) si existe; si no, la automática por
// fecha. null si no se puede calcular (sin inicio o sin temario). Los
// valores viejos de currentClass ya no deciden la semana.
function materialEffectiveWeekIdx(courseStart, manualWeek, calendar, todayYMD) {
  if (!Array.isArray(calendar) || !calendar.length) return null;
  if (typeof manualWeek === "number" && !isNaN(manualWeek)) return Math.max(0, Math.min(calendar.length - 1, Math.floor(manualWeek)));
  return materialAutoWeekIdx(courseStart, todayYMD, calendar.length);
}
// De dónde sale la semana efectiva: "manual" (el maestro la corrigió)
// o "auto" (se calcula sola por fecha); null si no hay semana.
function materialWeekSource(manualWeek, hasWeek) {
  if (!hasWeek) return null;
  return (typeof manualWeek === "number" && !isNaN(manualWeek)) ? "manual" : "auto";
}
// ---------- Semana por grupo (v42.51) ----------
// Precedencia de la semana de un grupo, espejo de classEffectiveWeekIdx
// del portal de maestros: 1) classes.startDate (automática, avanza
// sola) 2) currentClass viejo (estático) 3) herencia del curso SOLO
// si es la clase por defecto de su (maestra, curso) 4) null.
// classDoc: documento de la clase (con id si se conoce); isDefault:
// si es la clase por defecto. Devuelve {weekIdx, source} con source
// "grupo" | "clase" | "curso" | null. Función pura.
function storedWeekIdxServer(calendar, stored) {
  if (!Array.isArray(calendar) || !calendar.length) return null;
  if (stored && typeof stored === "object" && typeof stored.week === "number" && !isNaN(stored.week)) {
    return Math.max(0, Math.min(calendar.length - 1, Math.floor(stored.week)));
  }
  if (typeof stored === "number" && !isNaN(stored)) {
    for (let i = 0; i < calendar.length; i++) if ((calendar[i].topicIdxs || []).includes(stored)) return i;
    for (let t = stored - 1; t >= 0; t--) {
      for (let i = 0; i < calendar.length; i++) if ((calendar[i].topicIdxs || []).includes(t)) return i;
    }
    return 0;
  }
  return null;
}
function groupWeekIdx(classDoc, isDefault, courseStart, manualWeek, calendar, todayYMD) {
  if (!Array.isArray(calendar) || !calendar.length) return { weekIdx: null, source: null };
  const groupStart = classDoc ? String(classDoc.startDate || "").slice(0, 10) : "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(groupStart)) {
    const idx = materialAutoWeekIdx(groupStart, todayYMD, calendar.length);
    return { weekIdx: idx, source: idx == null ? null : "grupo" };
  }
  if (classDoc && classDoc.currentClass !== undefined && classDoc.currentClass !== null) {
    const idx = storedWeekIdxServer(calendar, classDoc.currentClass);
    return { weekIdx: idx, source: idx == null ? null : "clase" };
  }
  if (isDefault) {
    const idx = materialEffectiveWeekIdx(courseStart, manualWeek, calendar, todayYMD);
    return { weekIdx: idx, source: idx == null ? null : "curso" };
  }
  return { weekIdx: null, source: null };
}
// Clase de un alumno en el servidor: la de su ficha (classId) o la
// por defecto de su (maestra, curso), la más antigua. Devuelve
// {classDoc, isDefault} (classDoc con id, o null).
async function loadStudentClassServer(st) {
  let classDoc = null;
  let isDefault = false;
  try {
    const all = await db.collection("classes").get();
    const mine = [];
    all.forEach(d => {
      const c = d.data() || {};
      if (c.teacherId === st.teacherId && c.courseId === st.courseId && c.active !== false) mine.push({ id: d.id, ...c });
    });
    mine.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    if (st.classId) classDoc = mine.find(c => c.id === String(st.classId)) || null;
    if (!classDoc && st.classId) {
      const cs = await db.collection("classes").doc(String(st.classId)).get();
      if (cs.exists) classDoc = { id: cs.id, ...(cs.data() || {}) };
    }
    if (!classDoc && mine.length) classDoc = mine[0];
    // Sin ninguna clase registrada se hereda la semana del curso
    // (comportamiento anterior a v42.51); con clases, solo la por
    // defecto hereda.
    isDefault = !classDoc ? true : !!(mine.length && mine[0].id === classDoc.id);
  } catch (e) { /* sin clase: semana del curso / sin definir */ }
  return { classDoc, isDefault };
}

// Primera semana (1-based) cuya fecha de clase cae en o después del
// ingreso del alumno. Sin fecha de ingreso o sin inicio del curso no se
// puede derivar: null (entonces no se filtra). Misma cuenta que las
// semanas pagables: inicio del curso + pasos de 7 días.
function materialEntryWeek1Based(courseStart, studentStart) {
  const cs = String(courseStart || "").slice(0, 10);
  const ss = String(studentStart || "").slice(0, 10);
  const csMs = paymentParseYMD(cs);
  if (csMs == null || !/^\d{4}-\d{2}-\d{2}$/.test(ss)) return null;
  if (ss <= cs) return 1;
  const ssMs = paymentParseYMD(ss);
  if (ssMs == null) return null;
  return 1 + Math.ceil((ssMs - csMs) / (7 * 24 * 60 * 60 * 1000));
}
// Prefijo numérico del título: "3.1 — ..." -> "3.1"; null si no lo tiene.
function materialTopicNumberOf(title) {
  const m = /^\s*(\d+)\.(\d+)\b/.exec(String(title || ""));
  return m ? (m[1] + "." + m[2]) : null;
}
// ¿El título es el documento del temario completo? Se oculta del alumno.
function materialIsTemarioTitle(title) {
  return /^\s*temario\b/i.test(String(title || ""));
}
// Índice del módulo al que pertenece un nombre de tema de Classroom
// (normalizado): exacto, uno contiene al otro, o todas sus palabras
// están en el módulo. null si no casa con ningún módulo.
function materialModuleIdxForTopicName(topicName, moduleTitles) {
  const nt = materialNormTopicName(topicName);
  if (!nt) return null;
  const norms = (moduleTitles || []).map(materialNormTopicName);
  let i = norms.indexOf(nt);
  if (i >= 0) return i;
  for (let k = 0; k < norms.length; k++) {
    if (norms[k] && (norms[k].includes(nt) || nt.includes(norms[k]))) return k;
  }
  const words = nt.split(" ").filter(w => w.length > 2);
  if (words.length) {
    for (let k = 0; k < norms.length; k++) {
      if (words.every(w => norms[k].includes(w))) return k;
    }
  }
  return null;
}
// Clasifica un material de Classroom a un módulo del temario:
// { kind: "module", idx } | { kind: "general" } | { kind: "temario" }.
// PRIMERO por el nombre del tema de Classroom; SEGUNDO por el prefijo
// numérico del título combinado con el tema (el número solo no basta:
// en Administrativo el 1.1 se repite entre módulos). Sin tema que case
// y sin número: "Material general", que sigue visible (Reglamento,
// Introducción a plataformas.), salvo el documento "Temario", que se oculta.
function materialClassifyModule(m, topics, syllabus) {
  const title = (m && m.title) || "";
  if (materialIsTemarioTitle(title)) return { kind: "temario" };
  const modules = (Array.isArray(syllabus) ? syllabus : []).map(x => (x && x.title) || "");
  // El topicId llega como texto o como número según la respuesta de
  // Google: se compara como texto en ambos lados. Con === estricto un
  // topicId numérico (887614981873) no empata con su texto
  // ("887614981873") y el material caía en general aunque trajera el
  // tema asignado en Classroom (27 nov 2026: el usuario SÍ asigna el
  // tema a cada material). Sin topicId no se busca (no casa con nada).
  const tid = (m && m.topicId) ? String(m.topicId) : "";
  const topic = tid ? (topics || []).find(t => t && t.topicId && String(t.topicId) === tid) : undefined;
  const topicName = topic ? (topic.name || "") : "";
  const byTopic = materialModuleIdxForTopicName(topicName, modules);
  if (byTopic !== null) return { kind: "module", idx: byTopic };
  const num = materialTopicNumberOf(title);
  if (num) {
    const cands = [];
    (Array.isArray(syllabus) ? syllabus : []).forEach((mod, mi) => {
      (Array.isArray(mod.topics) ? mod.topics : []).forEach(t => {
        if (materialTopicNumberOf(t) === num) cands.push(mi);
      });
    });
    const uniq = [...new Set(cands)];
    if (uniq.length === 1) return { kind: "module", idx: uniq[0] };
    if (uniq.length > 1) {
      const byTopic2 = materialModuleIdxForTopicName(topicName, uniq.map(i => modules[i]));
      if (byTopic2 !== null) return { kind: "module", idx: uniq[byTopic2] };
    }
  }
  return { kind: "general" };
}
// Nombre a mostrar de una materia del temario: se quita el prefijo
// numérico ("1.0 ", "3.0 ") y se pone en tipo título, con las
// preposiciones en minúscula ("Tópicos de Manufactura",
// "Metodología Lean Manufacturing–Six Sigma"). Solo se usa cuando
// ningún tema de Classroom casa con la materia; si hay tema, el
// encabezado es el nombre del tema.
function materialDisplayModuleName(title) {
  const t = String(title || "").replace(/^\s*\d+(?:\.\d+)?\s*[-–—.]?\s*/, "").toLowerCase();
  const small = new Set(["de", "la", "el", "los", "las", "en", "y", "a", "del", "con", "por", "para", "e", "o"]);
  return t.replace(/(^|[\s–—\-/])([a-záéíóúñ]+)/g, (match, sep, word, offset) => {
    if (offset > 0 && small.has(word)) return sep + word;
    return sep + word.charAt(0).toUpperCase() + word.slice(1);
  });
}
// Grupo de un material para el portal del alumno: { group, groupName,
// idx } o { group: "", groupName: "", idx: null } si no casa con
// ninguna materia (queda en "Material general"). group es la clave
// normalizada del título de la materia; groupName, el encabezado: el
// nombre del primer tema de Classroom que casa con esa materia, o el
// nombre limpio de la materia si ningún tema casa con ella. La
// respuesta nunca lleva el temario ni números de semana: solo la clave
// y el nombre del grupo al que pertenece cada material.
function materialGroupFor(m, topics, syllabus) {
  const c = materialClassifyModule(m, topics, syllabus);
  if (c.kind !== "module") return { group: "", groupName: "", idx: null };
  const modules = (Array.isArray(syllabus) ? syllabus : []).map(x => (x && x.title) || "");
  const group = materialNormTopicName(modules[c.idx]);
  if (!group) return { group: "", groupName: "", idx: null };
  let groupName = "";
  (topics || []).some(t => {
    if (materialModuleIdxForTopicName(t && t.name, modules) === c.idx) { groupName = (t && t.name) || ""; return true; }
    return false;
  });
  if (!groupName) groupName = materialDisplayModuleName(modules[c.idx]);
  return { group, groupName, idx: c.idx };
}
// Orden dentro de una materia: por el número del tema al inicio del
// título (1.1, 1.2...; numérico, para que 3.10 quede después de 3.9),
// luego por el título completo. Sin número, por título. Pura, para
// poder probarla en Node. (1 dic 2026: los materiales salían revueltos
// porque dentro de cada materia quedaba el orden de llegada de
// Classroom, que viene desordenado.)
function materialTitleCompare(a, b) {
  const na = materialTopicNumberOf(a);
  const nb = materialTopicNumberOf(b);
  if (na && nb && na !== nb) {
    const pa = na.split(".").map(Number);
    const pb = nb.split(".").map(Number);
    return (pa[0] - pb[0]) || (pa[1] - pb[1]);
  }
  if (na && !nb) return -1;
  if (!na && nb) return 1;
  return String(a || "").localeCompare(String(b || ""), "es");
}
// Agrupa los materiales ya filtrados por materia, en orden de materia:
// cada material de una materia lleva group/groupName; los de
// "Material general" quedan sin esos campos. Dentro de cada materia
// van por número de tema y título (materialTitleCompare); las materias
// van en el orden del temario y el "Material general" al final.
// Quita de un material de Classroom solo los adjuntos de vídeo cuyo ID
// de Drive coincide con una Grabación registrada en el portal (v42.44,
// ajuste 10 dic 2026: antes el servidor no tocaba los adjuntos y el
// cliente ocultaba el material entero, con lo que se perdía de vista
// el resumen en PDF que venía en el mismo material, p. ej. la Clase 12
// 3.3 "grabación y resumen"). Devuelve el mismo material si no hay nada
// que quitar; una copia con los adjuntos que quedan si se quitó alguno;
// null si se quedó sin adjuntos y sí tenía (entonces el material se
// oculta entero). No muta el material original.
function stripDuplicateVideoAttachments(m, recDriveIds) {
  if (!m || !Array.isArray(m.materials) || !m.materials.length) return m;
  if (!recDriveIds || !recDriveIds.size) return m;
  const kept = m.materials.filter(att => {
    const f = att && att.driveFile && att.driveFile.driveFile;
    return !(f && f.id && recDriveIds.has(String(f.id)));
  });
  if (kept.length === m.materials.length) return m;
  if (!kept.length) return null;
  return Object.assign({}, m, { materials: kept });
}

function groupStudentMaterials(materials, topics, syllabus) {
  const list = Array.isArray(materials) ? materials : [];
  const decorated = list.map((m, i) => {
    const g = materialGroupFor(m, topics, syllabus);
    return { m, i, g, ord: g.idx === null ? Infinity : g.idx };
  });
  decorated.sort((a, b) => (a.ord - b.ord) || materialTitleCompare(a.m.title, b.m.title) || (a.i - b.i));
  return decorated.map(d => {
    if (!d.g.group) return d.m;
    const out = { ...d.m, group: d.g.group, groupName: d.g.groupName };
    return out;
  });
}
// Filtra los materiales ya mapeados (forma {id, title, description,
// topicId, updateTime, materials}) por el rango de materias
// [entrada, actual] del alumno. opts: {courseId, syllabus,
// courseStart, studentStart, manualWeek, todayYMD}. Sin temario o sin
// fecha de ingreso definible no se filtra (se devuelve todo, salvo el
// documento Temario, que siempre se oculta). Sin semana actual
// definible el tope es la última materia. Nunca devuelve el temario:
// la semana actual se devuelve aparte, en la respuesta de
// getStudentCourseMaterials (currentWeek/totalWeeks/weekSource).
function filterStudentMaterials(materials, topics, opts) {
  const list = Array.isArray(materials) ? materials : [];
  const hideTemario = (arr) => arr.filter(m => !materialIsTemarioTitle((m && m.title) || ""));
  const syllabus = Array.isArray(opts.syllabus) ? opts.syllabus : [];
  const calendar = buildPaymentWeekCalendar(opts.courseId, syllabus);
  if (!calendar.length) return hideTemario(list);
  // v42.51: con grupo, entrada y semana actual son las del grupo.
  // opts.groupWeekIdx !== undefined manda (null = grupo sin semana:
  // no se filtra, se muestra todo salvo el Temario).
  const entryBase = opts.groupStart || opts.courseStart;
  const entryWeek = materialEntryWeek1Based(entryBase, opts.studentStart);
  if (entryWeek == null) return hideTemario(list);
  const entryModuleIdx = materialModuleIndexOfWeek(calendar, entryWeek - 1);
  if (entryModuleIdx == null) return hideTemario(list);
  const titles = materialModuleTitlesOf(calendar);
  if (opts.groupWeekIdx !== undefined && opts.groupWeekIdx === null) return hideTemario(list);
  const curWeekIdx = opts.groupWeekIdx !== undefined
    ? opts.groupWeekIdx
    : materialEffectiveWeekIdx(opts.courseStart, opts.manualWeek, calendar, opts.todayYMD);
  const currentModuleIdx = curWeekIdx == null ? titles.length - 1 : materialModuleIndexOfWeek(calendar, curWeekIdx);
  if (currentModuleIdx == null) return hideTemario(list);
  return list.filter(m => {
    const c = materialClassifyModule(m, topics, syllabus);
    if (c.kind === "temario") return false;
    if (c.kind === "general") return true;
    return c.idx >= entryModuleIdx && c.idx <= currentModuleIdx;
  });
}

exports.getStudentCourseMaterials = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const studentId = data && typeof data.studentId === "string" ? data.studentId.trim() : "";
  if (!studentId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el alumno.");
  }
  const studentSnap = await db.collection("students").doc(studentId).get();
  if (!studentSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const st = studentSnap.data() || {};
  const callerUid = context.auth.uid;
  const [adminSnap, managerSnap] = await Promise.all([
    db.collection("admins").doc(callerUid).get(),
    db.collection("managers").doc(callerUid).get(),
  ]);
  const isOwnStudent = st.authUid === callerUid;
  const isOwnTeacher = st.teacherId === callerUid;
  if (!isOwnStudent && !isOwnTeacher && !adminSnap.exists && !managerSnap.exists) {
    throw new functions.https.HttpsError("permission-denied", "Solo el alumno, su maestro, el administrador o la gestora puede ver este material.");
  }
  // Un alumno archivado no ve su curso: su ficha se trata como sin
  // vincular. El maestro, el admin y la gestora sí pueden seguir
  // consultándola (por ejemplo, para revisar su material).
  if (st.archived === true && isOwnStudent && !isOwnTeacher && !adminSnap.exists && !managerSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  // El id del curso de Classroom NO se guarda como campo: se saca del
  // classroomUrl del curso o del teacherClassroomUrl de la ficha.
  // También se guarda el startDate del curso: el filtro por materia lo
  // necesita para la semana de entrada del alumno.
  let classroomUrl = (st.teacherClassroomUrl || "").trim();
  let courseStartDate = "";
  // Grabaciones registradas del curso (courses/{id}.recordings): la
  // separación de duplicados del servidor (v42.44) necesita sus IDs de
  // Drive. Sin curso no hay grabaciones que comparar.
  let courseRecordings = [];
  if (st.courseId) {
    const courseSnap = await db.collection("courses").doc(st.courseId).get();
    const courseUrl = courseSnap.exists ? ((courseSnap.data() || {}).classroomUrl || "").trim() : "";
    if (courseUrl) classroomUrl = courseUrl;
    if (courseSnap.exists) {
      const cd = courseSnap.data() || {};
      courseStartDate = String(cd.startDate || "").slice(0, 10);
      courseRecordings = Array.isArray(cd.recordings) ? cd.recordings : [];
    }
  }
  // v42.51: temario/config y clase del alumno se cargan ANTES de los
  // retornos tempranos, para que la semana de su grupo
  // (currentWeek/totalWeeks/weekSource) viaje también sin Classroom
  // enlazado o sin conexión (Mi clase la muestra igual).
  let courseConfigData = { syllabus: [], manualWeek: undefined };
  if (st.courseId) {
    try {
      const cfgSnap = await db.collection("courses").doc(st.courseId).collection("private").doc("config").get();
      if (cfgSnap.exists) {
        const cfg = cfgSnap.data() || {};
        if (Array.isArray(cfg.syllabus)) courseConfigData.syllabus = cfg.syllabus;
        if (typeof cfg.manualWeek === "number") courseConfigData.manualWeek = cfg.manualWeek;
      }
    } catch (e) { /* sin config: sin filtro de materias */ }
  }
  const { classDoc, isDefault: classIsDefault } = await loadStudentClassServer(st);
  const classTimezone = classTimezoneOfServer(classDoc);
  const todayYMD = paymentDayYMDInZone(Date.now(), classTimezone);
  const weekCalendar = buildPaymentWeekCalendar(st.courseId || "", courseConfigData.syllabus);
  const groupWeek = groupWeekIdx(classDoc, classIsDefault, courseStartDate, courseConfigData.manualWeek, weekCalendar, todayYMD);
  const groupStartDate = classDoc && /^\d{4}-\d{2}-\d{2}$/.test(String(classDoc.startDate || "").slice(0, 10))
    ? String(classDoc.startDate).slice(0, 10) : "";
  const currentModuleIdx = groupWeek.weekIdx == null ? null : materialModuleIndexOfWeek(weekCalendar, groupWeek.weekIdx);
  const currentModuleTitle = currentModuleIdx == null ? "" : ((courseConfigData.syllabus[currentModuleIdx] || {}).title || "");
  const weekFields = {
    currentWeek: groupWeek.weekIdx == null ? null : groupWeek.weekIdx + 1,
    totalWeeks: weekCalendar.length || null,
    weekSource: groupWeek.source,
    classTimezone,
    classStartDate: groupStartDate || null,
    // v42.52: materia en curso del grupo (índice y nombre a mostrar)
    // para "Mis calificaciones" del alumno. Sin total de semanas en
    // lo que se pinta: el cliente nunca muestra totalWeeks.
    currentModuleIdx,
    currentModuleName: currentModuleTitle ? materialDisplayModuleName(currentModuleTitle) : null,
  };
  // Autocorrección denormalizada (como classTimezone): la ficha lleva
  // classTimezone y classStartDate de su grupo al día.
  const fichaFix = {};
  if (st.classTimezone !== classTimezone) fichaFix.classTimezone = classTimezone;
  if (groupStartDate && st.classStartDate !== groupStartDate) fichaFix.classStartDate = groupStartDate;
  if (Object.keys(fichaFix).length) {
    try { await db.collection("students").doc(studentId).update(fichaFix); } catch (e) { /* no bloquea la lectura */ }
  }
  const m = /classroom\.google\.com\/c\/([A-Za-z0-9_-]+)/.exec(classroomUrl || "");
  if (!m) {
    return { ok: true, connected: false, reason: "no-classroom", topics: [], materials: [], ...weekFields };
  }
  const courseId = normalizeClassroomCourseId(m[1]);
  let token = await getClassroomAccessToken(st.teacherId);
  if (!token) {
    return { ok: true, connected: false, reason: "teacher-not-connected", topics: [], materials: [], ...weekFields };
  }
  const getJson = async (path) => {
    const res = await fetch("https://classroom.googleapis.com/v1" + path, {
      method: "GET",
      headers: { Authorization: "Bearer " + token },
    });
    let payload = {};
    const text = await res.text();
    if (text) {
      try { payload = JSON.parse(text); } catch (e) { payload = {}; }
    }
    return { status: res.status, data: payload };
  };
  // Como classroomProxy: ante un 401 se renueva el token y se reintenta
  // una sola vez. Cualquier otro error de Google se registra con el
  // paso, el status y el cuerpo de la respuesta (antes el fallo era
  // invisible: solo quedaba el 500 sin detalle en los registros) y se
  // traduce a un código que el portal puede mostrar: 403 = el permiso
  // guardado no incluye ver materiales/temas (el maestro debe
  // desconectar y volver a conectar su Classroom para dar el permiso);
  // 404 = el curso no existe en Classroom (revisar el enlace del
  // curso); lo demás sigue siendo un error interno con reintento.
  const getWithRetry = async (path) => {
    let out = await getJson(path);
    if (out.status === 401) {
      const token2 = await getClassroomAccessToken(st.teacherId, true);
      if (token2) {
        token = token2;
        out = await getJson(path);
      }
    }
    if (out.status !== 200) {
      const googleErr = (out.data && out.data.error && (out.data.error.message || out.data.error.status)) || "";
      console.error(`[getStudentCourseMaterials] Classroom devolvió ${out.status} en ${path} (curso ${courseId}, maestro ${st.teacherId}): ${String(googleErr).slice(0, 300)}`);
      if (out.status === 403) {
        throw new functions.https.HttpsError("failed-precondition", "Classroom no dio permiso para ver los materiales de este curso. El maestro debe desconectar y volver a conectar su Classroom para dar el permiso.");
      }
      if (out.status === 404) {
        throw new functions.https.HttpsError("not-found", "El curso no se encontró en Classroom. Revisa el enlace de Classroom del curso.");
      }
      throw new functions.https.HttpsError("internal", "No se pudo cargar el material de Classroom. Inténtalo de nuevo.");
    }
    return out.data;
  };
  const base = "/courses/" + encodeURIComponent(courseId);
  // OJO (27 nov 2026): el endpoint de lista es EN PLURAL
  // (courseWorkMaterials); en singular Google devuelve un 404 con una
  // página HTML genérica, no un error JSON. La respuesta, en cambio,
  // trae la lista bajo la clave EN SINGULAR (courseWorkMaterial).
  // Materiales y temas son independientes: se piden en paralelo en vez
  // de uno tras otro (antes, dos idas y vueltas a Google en serie).
  const [matData, topData] = await Promise.all([
    getWithRetry(base + "/courseWorkMaterials?pageSize=50"),
    getWithRetry(base + "/topics?pageSize=50"),
  ]);
  // OJO (27 nov 2026): topics.list devuelve la lista bajo la clave EN
  // SINGULAR ("topic"), no "topics" — la misma trampa singular/plural
  // que courseWorkMaterial. Leer "topics" dejaba la lista vacía aunque
  // Google devolviera los 5 temas (diagnóstico en vivo 14:33: HTTP 200
  // con {"topic": [...]}). La plural queda como respaldo.
  const topicsList = Array.isArray(topData.topic) ? topData.topic : (Array.isArray(topData.topics) ? topData.topics : []);
  const topics = topicsList.map(t => ({
    topicId: t.topicId || "",
    name: t.name || "",
  }));
  const materials = (Array.isArray(matData.courseWorkMaterial) ? matData.courseWorkMaterial : []).map(mt => ({
    id: mt.id || "",
    title: mt.title || "",
    description: mt.description || "",
    topicId: mt.topicId || null,
    updateTime: mt.updateTime || "",
    materials: Array.isArray(mt.materials) ? mt.materials : [],
  }));
  // Señal para el registro: si Classroom devolvió la lista de temas
  // vacía pero hay materiales con tema asignado, el agrupado por tema
  // no puede funcionar (el portal agrupa por el número del título
  // como respaldo). El alumno igual ve sus materiales; esto solo deja
  // constancia de que los temas no llegaron.
  if (!topics.length && materials.some(mt => mt.topicId)) {
    console.error(`[getStudentCourseMaterials] Classroom devolvió 0 temas pero ${materials.filter(mt => mt.topicId).length} materiales traen topicId (curso ${courseId}, maestro ${st.teacherId})`);
  }
  // Filtrado por materia en el servidor: temario/config y clase ya
  // se cargaron arriba (v42.51, semana por grupo).
  const filtered = filterStudentMaterials(materials, topics, {
    courseId: st.courseId || "",
    syllabus: courseConfigData.syllabus,
    courseStart: courseStartDate,
    studentStart: st.startDate || "",
    manualWeek: courseConfigData.manualWeek,
    todayYMD,
    // v42.51: semana e inicio del grupo del alumno.
    groupWeekIdx: groupWeek.weekIdx,
    groupStart: groupStartDate || undefined,
  });
  const currentWeek = weekFields.currentWeek;
  const totalWeeks = weekFields.totalWeeks;
  const weekSource = weekFields.weekSource;
  // (v42.44, ajuste 10 dic 2026) Separación en el servidor: de cada
  // material se quita solo el adjunto de vídeo duplicado (ya registrado
  // como Grabación); los demás adjuntos (p. ej. el resumen en PDF) se
  // siguen devolviendo, y solo si el material se queda sin adjuntos se
  // cae de la lista. El cliente aplica la misma separación, así que
  // esto es idempotente. Con el ajuste apagado no se quita nada. Como
  // el material ya viene filtrado por fecha de ingreso, una grabación
  // que el alumno aún no puede ver tampoco puede quitarle nada.
  const hideDup = classDoc ? classDoc.hideClassroomDuplicates !== false : true;
  const recDriveIds = new Set();
  if (hideDup) courseRecordings.forEach(r => { const id = parseDriveFileId(r && r.url); if (id) recDriveIds.add(id); });
  const deduped = (hideDup && recDriveIds.size) ? filtered.map(m => stripDuplicateVideoAttachments(m, recDriveIds)).filter(m => m !== null) : filtered;
  // Agrupado por materia para el portal: cada material lleva su grupo
  // (clave normalizada del título de la materia) y el nombre a
  // mostrar; sin grupo queda en "Material general". Así un material
  // sin tema ("1.2 ...") cae en la misma materia que uno con el tema
  // asignado, en vez de partirse entre dos grupos.
  const grouped = groupStudentMaterials(deduped, topics, courseConfigData.syllabus);
  // (v42.44) El ajuste de la clase para ocultar el material de
  // Classroom duplicado viaja en la respuesta: el alumno no lee
  // `classes` (reglas), así que el servidor se lo pasa. Encendido por
  // defecto (clases viejas sin el campo también ocultan duplicados).
  return { ok: true, connected: true, topics, materials: grouped, currentWeek, totalWeeks, weekSource, classTimezone, classStartDate: groupStartDate || null, hideClassroomDuplicates: hideDup, currentModuleIdx: weekFields.currentModuleIdx, currentModuleName: weekFields.currentModuleName };
});

// ---------- Datos bancarios del maestro para el portal de alumnos ----------
// El alumno NO lee los datos bancarios directo en Firestore: las reglas
// no pueden comprobar "es alumno de este maestro" (no hay consultas en
// reglas, solo get() por ruta exacta), así que el portal del alumno pide
// los datos con esta función, que verifica con el Admin SDK que quien
// llama es el alumno de esa ficha y devuelve solo los datos de SU
// maestro. La gestora no puede leerlos ni por aquí ni por reglas.
// El maestro y el administrador leen y escriben directo en Firestore
// (colección `teacherPayments`, reglas en firestore.rules).
exports.getTeacherPaymentInfo = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const studentId = data && typeof data.studentId === "string" ? data.studentId.trim() : "";
  if (!studentId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el alumno.");
  }
  const studentSnap = await db.collection("students").doc(studentId).get();
  if (!studentSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const st = studentSnap.data() || {};
  if (st.authUid !== context.auth.uid) {
    throw new functions.https.HttpsError("permission-denied", "Solo el alumno de esa ficha puede ver los datos de pago de su maestro.");
  }
  // Un alumno archivado no ve su curso: su ficha se trata como sin vincular.
  if (st.archived === true) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const teacherId = (st.teacherId || "").trim();
  if (!teacherId) {
    return { ok: true, registered: false, payment: null };
  }
  const paySnap = await db.collection("teacherPayments").doc(teacherId).get();
  if (!paySnap.exists) {
    return { ok: true, registered: false, payment: null };
  }
  const p = paySnap.data() || {};
  const bank = String(p.bank || "").trim();
  const holder = String(p.holder || "").trim();
  if (!bank || !holder) {
    return { ok: true, registered: false, payment: null };
  }
  return {
    ok: true,
    registered: true,
    payment: {
      bank,
      holder,
      cardNumber: String(p.cardNumber || "").replace(/\D/g, ""),
      clabe: String(p.clabe || "").replace(/\D/g, ""),
    },
  };
});


// ---------- Lista de alumnos para inscribir en diplomados ----------
// El maestro de diplomado ya NO lee /students directo (la regla se lo
// quito): esta callable le devuelve SOLO lo que necesita el selector de
// inscripcion — nombre, curso y maestro actual — y nada mas. NUNCA
// devuelve CURP, telefono ni correo. Solo la llaman el administrador, la
// gestora o un maestro con al menos un diplomado asignado en su arreglo
// `diplomas`. Los alumnos archivados no salen (no se les inscribe nada
// nuevo); los de active === false tampoco.
exports.listDiplomaPickerStudents = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const uid = context.auth.uid;
  const [adminSnap, managerSnap, teacherSnap] = await Promise.all([
    db.collection("admins").doc(uid).get(),
    db.collection("managers").doc(uid).get(),
    db.collection("teachers").doc(uid).get(),
  ]);
  const isDiplomaTeacher = teacherSnap.exists
    && Array.isArray(teacherSnap.data().diplomas)
    && teacherSnap.data().diplomas.length > 0;
  if (!adminSnap.exists && !managerSnap.exists && !isDiplomaTeacher) {
    throw new functions.https.HttpsError("permission-denied", "Solo el administrador, la gestora o un maestro de diplomado puede ver la lista de alumnos.");
  }
  const [studentsSnap, coursesSnap] = await Promise.all([
    db.collection("students").get(),
    db.collection("courses").get(),
  ]);
  const courseById = {};
  coursesSnap.forEach(d => { courseById[d.id] = d.data() || {}; });
  const students = [];
  studentsSnap.forEach(d => {
    const st = d.data() || {};
    if (st.active === false || st.archived === true) return;
    const course = courseById[st.courseId] || {};
    students.push({
      id: d.id,
      name: st.name || "",
      courseName: course.name || "",
      teacherName: st.teacherName || course.teacher || "",
      authUid: st.authUid || "",
    });
  });
  students.sort((a, b) => a.name.localeCompare(b.name, "es"));
  return { ok: true, students };
});

// ---------- Envío de comprobante de pago (Mis pagos) ----------
// El alumno ya no escribe directo en students/{id}/payments: esta
// callable replica EN EL SERVIDOR la validación que hacía el portal de
// alumnos (payableWeeks, validatePayment y checkReceiptReuse en
// alumnos-live-restore/index.html), para que un cliente modificado no
// pueda pagar semanas futuras, inventar el monto ni reusar un
// comprobante. Solo puede llamarla el propio alumno (authUid de la
// ficha), su maestro o el administrador.
//
// REGLAS (idénticas a las del cliente):
//  - Fecha de la semana N: startDate del CURSO (courses/{id}.startDate,
//    o el startDate de la ficha si el curso no tiene) + (N-1)*7 días.
//  - Solo se pagan semanas desde el ingreso del alumno (la primera cuya
//    fecha cae en o después de su startDate) y con fecha de clase hasta
//    hoy; nunca semanas futuras ni anteriores al ingreso.
//  - Tope de semanas: el calendario del curso derivado del temario,
//    EXACTAMENTE como buildWeekCalendar del portal de maestros (misma
//    derivación: WEEK_PLAN Industrial 53, Administrativo 54,
//    Recursos Humanos 54 (v42.47); otros cursos, 1 tema = 1 semana).
//    El temario se lee de courses/{id}/private/config (Admin SDK); si el
//    curso no tiene temario, no hay tope. El portal del alumno ya no
//    calcula el tope (pasa totalWeeks: 0): el servidor es quien lo impone.
//    getStudentClassroomWork solo lee classroomUrl del curso.
//  - Precio según la FECHA DE LA CLASE, no la fecha de pago: $90 si la
//    clase cae en 2026, $100 desde el 1 de enero de 2027. El monto debe
//    ser exactamente la suma de las semanas.
//  - La fecha de la transferencia no puede ser futura.
//  - El comprobante (receiptHash) no puede ser el de un pago confirmado
//    ni de uno en revisión de esta ficha; y si el mismo comprobante ya
//    se envió 3 veces hoy (día en America/Chihuahua, cualquier estado),
//    el siguiente intento queda bloqueado por el resto del día.
//  - Las semanas ya pagadas (confirmado) o en revisión (pendiente) no
//    se pueden volver a pagar.
// El documento creado tiene la misma forma que escribía el cliente
// (status "pendiente", manual:false), para que la cola del maestro y el
// resumen del alumno lo lean sin cambios.

// Calendario de semanas del curso: misma derivación que el portal de
// alumnos (ver WEEK_PLAN y buildWeekCalendar ahí).
const PAYMENT_WEEK_PLAN = {
  industrial: [4, 5, 5, 4, 5, 4, 5, 4, 5, 4, 4, 4],
  administrativo: [3, 3, 6, 6, 5, 5, 4, 5, 4, 5, 4, 4],
  rrhh: [4, 4, 6, 4, 4, 5, 5, 5, 4, 4, 4, 5], // v42.47: 54 semanas
  psicologia: [5, 4, 4, 4, 4, 4, 4, 6, 5, 5, 5, 4], // v42.51: 54 sesiones
  asistente: [6, 6, 3, 4, 5, 4, 6, 6, 5, 3, 2, 3], // v42.51: 53 sesiones
  especial: [2, 4, 7, 5, 5, 4, 3, 7, 3, 5, 5, 4], // v42.51: 54, proporcional a horas
};
function flattenSyllabusForPayment(syllabus) {
  const out = [];
  (Array.isArray(syllabus) ? syllabus : []).forEach(m => {
    (Array.isArray(m.topics) ? m.topics : []).forEach(t => out.push({ index: out.length, module: m.title || "", topic: t }));
  });
  return out;
}
function weeksOfModuleForPayment(items, weekCount) {
  const w = Math.max(1, weekCount | 0);
  const base = Math.floor(items.length / w), rem = items.length % w;
  const out = [];
  let p = 0;
  for (let i = 0; i < w; i++) {
    const take = base + (i < rem ? 1 : 0);
    out.push(items.slice(p, p + take));
    p += take;
  }
  return out;
}
// Calendario de semanas del curso (una entrada por semana): la misma
// derivación que buildWeekCalendar del cliente. Sin temario devuelve []
// (total 0 = sin tope de calendario).
function buildPaymentWeekCalendar(courseId, syllabus) {
  const plan = PAYMENT_WEEK_PLAN[courseId] || null;
  const flat = flattenSyllabusForPayment(syllabus || []);
  const modules = [];
  flat.forEach(it => {
    const last = modules[modules.length - 1];
    if (last && last.title === it.module) last.items.push(it);
    else modules.push({ title: it.module, items: [it] });
  });
  const weeks = [];
  modules.forEach((m, mi) => {
    const w = (plan && plan[mi]) ? plan[mi] : Math.max(1, m.items.length);
    weeksOfModuleForPayment(m.items, w).forEach(items => {
      weeks.push({ week: weeks.length + 1, module: m.title, topicIdxs: items.map(t => t.index), topics: items.map(t => t.topic) });
    });
  });
  return weeks;
}
// "YYYY-MM-DD" -> ms de medianoche UTC, o null si no se puede leer.
function paymentParseYMD(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s == null ? "" : s).trim());
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3]);
}
function paymentFmtYMD(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate());
}
// Fecha de la clase de la semana N (1-based) desde el inicio del curso.
// Adelanto máximo: 4 semanas (28 días). Una semana se puede pagar si su
// fecha de clase es <= hoy + 28 días; más allá se rechaza.
const ADVANCE_PAY_DAYS = 28;
function paymentWeekDate(courseStart, n) {
  const base = paymentParseYMD(courseStart);
  if (base == null || !(n >= 1)) return "";
  return paymentFmtYMD(base + (n - 1) * 7 * 86400000);
}
// Precio de una clase según SU fecha: $90 en 2026, $100 desde 2027-01-01.
function paymentPriceForWeekDate(ymd) {
  if (!ymd) return 90;
  return ymd < "2027-01-01" ? 90 : 100;
}
// Primera semana (1-based) cuya fecha de clase cae en o después del
// ingreso del alumno. Sin fecha de ingreso: la semana 1.
function paymentEntryWeek(courseStart, studentStart) {
  const cs = String(courseStart || "").slice(0, 10);
  const ss = String(studentStart || "").slice(0, 10);
  if (!ss || ss <= cs) return 1;
  const ms = paymentParseYMD(ss) - paymentParseYMD(cs);
  if (ms == null || isNaN(ms)) return 1;
  return 1 + Math.ceil(ms / (7 * 86400000));
}
// Zona horaria de una clase (v42.5): cada clase guarda la suya en
// classes/{id}.timezone (IANA, ej. "America/Chihuahua" o
// "America/Ciudad_Juarez"); la maestra la pone al registrar la clase
// (se captura sola de su navegador) y la puede corregir en el
// administrador de clases. Las clases viejas sin el campo usan
// America/Chihuahua, la referencia que el portal ya usaba. La zona
// vive en la clase, no en el perfil de la maestra: el horario está en
// la clase. La semana actual y la hora de clase se calculan en la zona
// de la clase, no en la del servidor ni en la de quien mira.
const DEFAULT_CLASS_TIMEZONE = "America/Chihuahua";
function isValidTimeZone(tz) {
  if (typeof tz !== "string" || !tz.trim()) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz.trim() }); return true; }
  catch (e) { return false; }
}
function classTimezoneOfServer(cl) {
  const tz = cl && typeof cl.timezone === "string" ? cl.timezone.trim() : "";
  return isValidTimeZone(tz) ? tz : DEFAULT_CLASS_TIMEZONE;
}
// Día (YYYY-MM-DD) de un instante en una zona horaria dada.
function paymentDayYMDInZone(ms, tz) {
  if (!ms) return "";
  const zone = isValidTimeZone(tz) ? tz.trim() : DEFAULT_CLASS_TIMEZONE;
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
  } catch (e) { return ""; }
}
// Día (YYYY-MM-DD) de un instante en America/Chihuahua. Igual que
// dayYMDChihuahua del cliente: el día cambia a medianoche de Chihuahua,
// no a la del servidor.
function paymentDayYMDChihuahua(ms) {
  return paymentDayYMDInZone(ms, DEFAULT_CLASS_TIMEZONE);
}
// ms de un createdAt de Firestore (Timestamp con toMillis, número de ms
// o Date); null si no se puede ubicar en un día (entonces no cuenta
// para el límite diario, igual que en el cliente).
function paymentTsMillis(v) {
  if (v == null) return null;
  if (typeof v === "number" && isFinite(v)) return v;
  if (typeof v.toMillis === "function") {
    try { return v.toMillis(); } catch (e) { return null; }
  }
  if (v instanceof Date) return isNaN(v) ? null : v.getTime();
  if (typeof v.seconds === "number") return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1e6);
  return null;
}

exports.createStudentPayment = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const d = (data && typeof data === "object") ? data : {};
  const studentId = typeof d.studentId === "string" ? d.studentId.trim() : "";
  if (!studentId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el alumno.");
  }
  const studentRef = db.collection("students").doc(studentId);
  const studentSnap = await studentRef.get();
  if (!studentSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const st = studentSnap.data() || {};
  const callerUid = context.auth.uid;
  const isOwner = st.authUid === callerUid;
  const isTeacher = st.teacherId === callerUid;
  let isAdmin = false;
  if (!isOwner && !isTeacher) {
    const adminSnap = await db.collection("admins").doc(callerUid).get();
    isAdmin = adminSnap.exists;
  }
  if (!isOwner && !isTeacher && !isAdmin) {
    throw new functions.https.HttpsError("permission-denied", "Solo el alumno, su maestro o el administrador puede enviar este comprobante.");
  }
  // Un alumno archivado no puede enviar comprobantes: su ficha se trata
  // como sin vincular. Su maestro o el administrador sí pueden registrar
  // un pago manual por él si hace falta.
  if (st.archived === true && isOwner && !isTeacher && !isAdmin) {
    throw new functions.https.HttpsError("permission-denied", "Este alumno está archivado y no puede enviar comprobantes.");
  }
  const rawWeeks = Array.isArray(d.weeks) ? d.weeks : [];
  const weeks = rawWeeks.map(w => (typeof w === "string" ? parseInt(w, 10) : w));
  if (!weeks.length) {
    throw new functions.https.HttpsError("invalid-argument", "Elige al menos una semana para pagar.");
  }
  if (weeks.some(w => !Number.isInteger(w) || w < 1)) {
    throw new functions.https.HttpsError("invalid-argument", "Las semanas elegidas no son válidas.");
  }
  const uniqueWeeks = [...new Set(weeks)].sort((a, b) => a - b);
  if (uniqueWeeks.length !== weeks.length) {
    throw new functions.https.HttpsError("invalid-argument", "Hay una semana repetida en el pago.");
  }
  const amount = Number(d.amount);
  if (d.amount === "" || d.amount == null || isNaN(amount) || amount <= 0) {
    throw new functions.https.HttpsError("invalid-argument", "Escribe el monto que pagaste.");
  }
  // La fecha llega como transferDate (nombre del parámetro de la
  // callable); se guarda como receiptDate, el campo que ya leen los
  // portales. Se acepta receiptDate como alias por compatibilidad.
  const transferDate = typeof (d.transferDate || d.receiptDate) === "string" ? (d.transferDate || d.receiptDate).trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(transferDate)) {
    throw new functions.https.HttpsError("invalid-argument", "Elige la fecha de la transferencia.");
  }
  const receiptPath = typeof d.receiptPath === "string" ? d.receiptPath.trim() : "";
  if (!receiptPath) {
    throw new functions.https.HttpsError("invalid-argument", "Elige la foto o PDF de tu comprobante.");
  }
  const receiptHash = typeof d.receiptHash === "string" ? d.receiptHash.trim() : "";
  if (!receiptHash) {
    throw new functions.https.HttpsError("invalid-argument", "Elige la foto o PDF de tu comprobante.");
  }
  // Inicio del curso y temario (para las fechas de las semanas y el
  // tope del calendario). El temario vive en
  // courses/{id}/private/config y se lee con el Admin SDK, así que las
  // reglas no lo bloquean; si el curso aún lo trae en su propio
  // documento se usa ese como respaldo.
  const courseId = (st.courseId || "").trim();
  let courseStart = "";
  let courseSyllabus = [];
  if (courseId) {
    const courseSnap = await db.collection("courses").doc(courseId).get();
    if (courseSnap.exists) {
      const course = courseSnap.data() || {};
      courseStart = String(course.startDate || "").slice(0, 10);
      if (Array.isArray(course.syllabus)) courseSyllabus = course.syllabus;
    }
    try {
      const configSnap = await db.collection("courses").doc(courseId).collection("private").doc("config").get();
      if (configSnap.exists && Array.isArray((configSnap.data() || {}).syllabus)) {
        courseSyllabus = configSnap.data().syllabus;
      }
    } catch (e) { /* sin config: sin tope de calendario */ }
  }
  // v42.51: base de fechas = inicio de SU GRUPO (classes.startDate de
  // su clase, o la por defecto); si el grupo no tiene fecha, curso y
  // luego ingreso. Y se autocorrige classStartDate en la ficha.
  const { classDoc: payClassDoc } = await loadStudentClassServer(st);
  const groupStartDate = payClassDoc && /^\d{4}-\d{2}-\d{2}$/.test(String(payClassDoc.startDate || "").slice(0, 10))
    ? String(payClassDoc.startDate).slice(0, 10) : "";
  if (groupStartDate && st.classStartDate !== groupStartDate) {
    try { await db.collection("students").doc(studentId).update({ classStartDate: groupStartDate }); } catch (e) { /* no bloquea el pago */ }
  }
  courseStart = groupStartDate || courseStart || String(st.startDate || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(courseStart)) {
    throw new functions.https.HttpsError("failed-precondition", "El curso aún no tiene fecha de inicio registrada, así que no se pueden calcular las semanas a pagar.");
  }
  const today = paymentDayYMDChihuahua(Date.now());
  const maxPayDate = paymentFmtYMD((paymentParseYMD(today) || 0) + ADVANCE_PAY_DAYS * 86400000);
  const totalWeeks = buildPaymentWeekCalendar(courseId, courseSyllabus).length; // 0 = sin tope
  const paymentsSnap = await studentRef.collection("payments").get();
  const payments = [];
  paymentsSnap.forEach(p => payments.push({ id: p.id, ...p.data() }));
  const entryWeek = paymentEntryWeek(courseStart, st.startDate || "");
  const blockedPaid = new Set();
  const blockedPending = new Set();
  payments.forEach(p => {
    if (p.status === "confirmado") (Array.isArray(p.weeks) ? p.weeks : []).forEach(w => blockedPaid.add(w));
    else if (p.status === "pendiente") (Array.isArray(p.weeks) ? p.weeks : []).forEach(w => blockedPending.add(w));
  });
  let total = 0;
  for (const w of uniqueWeeks) {
    if (totalWeeks > 0 && w > totalWeeks) {
      throw new functions.https.HttpsError("failed-precondition", "La semana " + w + " está fuera del calendario del curso (el curso tiene " + totalWeeks + " semanas).");
    }
    if (w < entryWeek) {
      throw new functions.https.HttpsError("failed-precondition", "La semana " + w + " es anterior a tu ingreso al curso.");
    }
    const date = paymentWeekDate(courseStart, w);
    if (!date || date > maxPayDate) {
      throw new functions.https.HttpsError("failed-precondition", "La semana " + w + " tiene clase el " + (date || "—") + "; solo se pueden pagar hasta 4 semanas por adelantado.");
    }
    if (blockedPaid.has(w)) {
      throw new functions.https.HttpsError("failed-precondition", "La semana " + w + " ya está pagada.");
    }
    if (blockedPending.has(w)) {
      throw new functions.https.HttpsError("failed-precondition", "La semana " + w + " ya está en revisión.");
    }
    total += paymentPriceForWeekDate(date);
  }
  if (amount !== total) {
    throw new functions.https.HttpsError("invalid-argument", "El monto no coincide: las semanas elegidas suman $" + total + ". Revisa el monto de tu transferencia.");
  }
  if (transferDate > today) {
    throw new functions.https.HttpsError("invalid-argument", "La fecha de la transferencia no puede ser futura.");
  }
  // Reuso del comprobante (igual que checkReceiptReuse del cliente).
  const same = payments.filter(p => p && p.receiptHash === receiptHash);
  if (same.some(p => p.status === "confirmado")) {
    throw new functions.https.HttpsError("failed-precondition", "Este comprobante ya se usó en un pago confirmado (pagado). No se puede volver a usar.");
  }
  if (same.some(p => p.status === "pendiente")) {
    throw new functions.https.HttpsError("failed-precondition", "Este comprobante ya está en revisión en otro pago. Espera a que tu maestro lo revise.");
  }
  const todayCount = same.filter(p => paymentDayYMDChihuahua(paymentTsMillis(p.createdAt)) === today).length;
  if (todayCount >= 3) {
    throw new functions.https.HttpsError("failed-precondition", "Este comprobante ya se envió 3 veces hoy, inténtalo mañana.");
  }
  const ref = await studentRef.collection("payments").add({
    studentId,
    studentName: st.name || "",
    studentAuthUid: st.authUid || "",
    teacherId: st.teacherId || "",
    courseId: st.courseId || "",
    weeks: uniqueWeeks,
    amount,
    receiptPath,
    receiptHash,
    receiptDate: transferDate,
    status: "pendiente",
    rejectReason: "",
    manual: false,
    method: "",
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  // Push (v42.8): avisar a la maestra de que llegó un comprobante por
  // revisar. Nunca bloquea el pago: si el envío falla, solo queda en el
  // log y el pago ya quedó creado.
  try { await sendReceiptPush(st); } catch (e) { console.error("[push] No se pudo avisar del comprobante: " + ((e && e.message) || e)); }
  return { ok: true, paymentId: ref.id };
});

// ---------- Tareas y calificaciones (Classroom) para el portal de alumnos ----------
// Normaliza un nombre para compararlo: minúsculas, sin acentos, espacios
// recortados y colapsados.
function normPersonName(name) {
  return String(name || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/\s+/g, " ").trim();
}

// Normaliza un correo para compararlo: minúsculas y sin espacios.
function normEmail(v) {
  return String(v || "").trim().toLowerCase();
}

// Relaciona la ficha del alumno con el roster de Classroom PRIMERO POR
// CORREO: el correo de la ficha (campo `email`, o `accountEmail` de su
// cuenta vinculada del portal) contra el correo que Classroom guarda del
// alumno (profile.emailAddress). Así el nombre del portal se mantiene
// independiente del nombre en Classroom: si la alumna se llama Paola
// Loera en el portal y "Pao Vázquez" en Classroom, su correo es el que
// la identifica. Devuelve el userId si el correo coincide con un solo
// alumno del roster; null si coincide con más de uno (ambiguo, no se
// adivina: la callable responde matched:false); undefined si no hay
// correo o no coincide con nadie (entonces el llamador usa el nombre
// como respaldo).
function findRosterUserIdByEmail(email, roster) {
  const em = normEmail(email);
  if (!em) return undefined;
  const cand = Object.entries(roster || {}).filter(([, r]) => normEmail(r.email) === em);
  if (cand.length === 1) return cand[0][0];
  if (cand.length > 1) return null;
  return undefined;
}

// Relaciona la ficha del alumno con el roster de Classroom POR NOMBRE
// (respaldo cuando no hay correo o el correo no coincide con nadie):
// el portal no guarda el userId de Google del alumno. El portal de
// maestros relaciona cada entrega con un alumno del roster por su userId
// (showCourseWork: roster userId -> profile.name.fullName, y cada
// studentSubmission trae userId), así que aquí se busca el userId del
// roster cuyo fullName coincida con el nombre de la ficha. Primero
// coincidencia exacta; si no, normalizada (sin acentos ni mayúsculas).
// Si no hay coincidencia o hay más de un candidato, NO se adivina:
// devuelve null y la callable responde matched:false.
function findRosterUserId(studentName, roster) {
  const entries = Object.entries(roster || {});
  const exact = entries.filter(([, r]) => (r.name || "") === studentName);
  if (exact.length === 1) return exact[0][0];
  if (exact.length > 1) return null;
  const norm = normPersonName(studentName);
  if (!norm) return null;
  const cand = entries.filter(([, r]) => normPersonName(r.name) === norm);
  return cand.length === 1 ? cand[0][0] : null;
}

// Tareas y calificaciones del alumno en Classroom: solo puede llamarla
// el propio alumno, su maestro, el administrador o la gestora. Solo se
// muestran las tareas PUBLICADAS (el alumno no ve borradores) y solo la
// entrega de ESE alumno: nunca se devuelven entregas, nombres ni
// calificaciones de otros alumnos. Las tareas no son avance del curso:
// título, fecha de entrega y estado sí se muestran al alumno, pero la
// semana del curso nunca se devuelve aquí. Sin Classroom enlazado o sin
// conexión del maestro NO es un error: devuelve connected:false con el
// motivo, para que el portal muestre el mensaje que corresponde.
exports.getStudentClassroomWork = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const studentId = data && typeof data.studentId === "string" ? data.studentId.trim() : "";
  if (!studentId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el alumno.");
  }
  const studentSnap = await db.collection("students").doc(studentId).get();
  if (!studentSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const st = studentSnap.data() || {};
  const callerUid = context.auth.uid;
  const [adminSnap, managerSnap] = await Promise.all([
    db.collection("admins").doc(callerUid).get(),
    db.collection("managers").doc(callerUid).get(),
  ]);
  const isOwnStudent = st.authUid === callerUid;
  const isOwnTeacher = st.teacherId === callerUid;
  if (!isOwnStudent && !isOwnTeacher && !adminSnap.exists && !managerSnap.exists) {
    throw new functions.https.HttpsError("permission-denied", "Solo el alumno, su maestro, el administrador o la gestora puede ver estas tareas.");
  }
  // Un alumno archivado no ve su curso: su ficha se trata como sin
  // vincular. El maestro, el admin y la gestora sí pueden seguir
  // consultándola (por ejemplo, para revisar sus tareas).
  if (st.archived === true && isOwnStudent && !isOwnTeacher && !adminSnap.exists && !managerSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  // El id del curso de Classroom NO se guarda como campo: se saca del
  // classroomUrl del curso o del teacherClassroomUrl de la ficha (igual
  // que getStudentCourseMaterials).
  let classroomUrl = (st.teacherClassroomUrl || "").trim();
  if (st.courseId) {
    const courseSnap = await db.collection("courses").doc(st.courseId).get();
    const courseUrl = courseSnap.exists ? ((courseSnap.data() || {}).classroomUrl || "").trim() : "";
    if (courseUrl) classroomUrl = courseUrl;
  }
  const m = /classroom\.google\.com\/c\/([A-Za-z0-9_-]+)/.exec(classroomUrl || "");
  if (!m) {
    return { ok: true, connected: false, reason: "no-classroom", matched: false, works: [] };
  }
  const courseId = normalizeClassroomCourseId(m[1]);
  let token = await getClassroomAccessToken(st.teacherId);
  if (!token) {
    return { ok: true, connected: false, reason: "teacher-not-connected", matched: false, works: [] };
  }
  const getJson = async (path) => {
    const res = await fetch("https://classroom.googleapis.com/v1" + path, {
      method: "GET",
      headers: { Authorization: "Bearer " + token },
    });
    let payload = {};
    const text = await res.text();
    if (text) {
      try { payload = JSON.parse(text); } catch (e) { payload = {}; }
    }
    return { status: res.status, data: payload };
  };
  // Como classroomProxy y getStudentCourseMaterials: ante un 401 se
  // renueva el token y se reintenta una sola vez. Cualquier otro error
  // de Google es un error interno.
  const getWithRetry = async (path) => {
    let out = await getJson(path);
    if (out.status === 401) {
      const token2 = await getClassroomAccessToken(st.teacherId, true);
      if (token2) {
        token = token2;
        out = await getJson(path);
      }
    }
    if (out.status !== 200) {
      throw new functions.https.HttpsError("internal", "No se pudo cargar las tareas de Classroom. Inténtalo de nuevo.");
    }
    return out.data;
  };
  const base = "/courses/" + encodeURIComponent(courseId);
  // Roster del curso (igual que showCourseWork del portal de maestros):
  // userId -> nombre completo, foto y correo. El correo es la relación
  // principal entre la ficha del portal y las entregas de Classroom; el
  // nombre queda como respaldo cuando no hay correo.
  const rosterData = await getWithRetry(base + "/students?pageSize=100");
  const roster = {};
  (Array.isArray(rosterData.students) ? rosterData.students : []).forEach(s => {
    const prof = s.profile || {};
    roster[s.userId] = { name: (prof.name && prof.name.fullName) || s.userId, photoUrl: prof.photoUrl || "", email: prof.emailAddress || "" };
  });
  // v42.51: se prueban TODOS los correos conocidos de la ficha
  // (antes email||accountEmail probaba solo el primero y
  // classroomEnrolledEmail no se usaba); si ninguno coincide, por
  // nombre. Si un correo coincide con más de un alumno, no se
  // adivina con ese correo. Sin scope classroom.profile.emails el
  // roster trae emailAddress vacío y el nombre puede diferir: por
  // eso, si no empareja, igual se devuelven las tareas (abajo).
  // NO se agrega el scope nuevo (verificación de Google en curso).
  const candidateEmails = [st.email, st.accountEmail, st.classroomEnrolledEmail]
    .map(x => String(x || "").trim()).filter(Boolean);
  let myUserId = null;
  let sawAmbiguousEmail = false;
  for (const em of candidateEmails) {
    const hit = findRosterUserIdByEmail(em, roster);
    if (hit) { myUserId = hit; break; }
    if (hit === null) sawAmbiguousEmail = true;
  }
  // Correo ambiguo: no se adivina ni por nombre (como antes).
  if (!myUserId && !sawAmbiguousEmail) myUserId = findRosterUserId(st.name || "", roster);
  // Solo tareas PUBLICADAS: el alumno no ve borradores. Se traen
  // SIEMPRE, empareje o no (v42.51).
  const workData = await getWithRetry(base + "/courseWork?pageSize=50&courseWorkStates=PUBLISHED");
  const courseWork = Array.isArray(workData.courseWork) ? workData.courseWork : [];
  if (!myUserId) {
    // Tareas visibles y entregables aunque la entrega no se haya
    // podido vincular; sin estado ni calificación de nadie.
    const works = courseWork.map(w => ({
      id: w.id || "",
      title: w.title || "",
      description: w.description || "",
      dueDate: w.dueDate || null,
      dueTime: w.dueTime || null,
      maxPoints: w.maxPoints == null ? null : w.maxPoints,
      alternateLink: w.alternateLink || "",
      submissionState: "",
      assignedGrade: null,
      late: false,
      attachments: [],
      shortAnswer: "",
      courseId: courseId,
      courseWorkId: w.id || "",
      submissionId: "",
    }));
    return { ok: true, connected: true, matched: false, works };
  }
  // Las entregas de cada tarea son independientes: se piden en paralelo
  // en vez de una por una en serie (antes, una ida y vuelta a Google por
  // tarea). El orden de salida es el mismo que el de courseWork.
  const subDatas = await Promise.all(courseWork.map(w =>
    getWithRetry(base + "/courseWork/" + encodeURIComponent(w.id) + "/studentSubmissions?pageSize=100")));
  const works = courseWork.map((w, i) => {
    const subData = subDatas[i] || {};
    const mine = (Array.isArray(subData.studentSubmissions) ? subData.studentSubmissions : [])
      .find(s => s.userId === myUserId) || null;
    return {
      id: w.id || "",
      title: w.title || "",
      description: w.description || "",
      dueDate: w.dueDate || null,
      dueTime: w.dueTime || null,
      maxPoints: w.maxPoints == null ? null : w.maxPoints,
      alternateLink: w.alternateLink || "",
      submissionState: mine ? (mine.state || "") : "",
      assignedGrade: mine && mine.assignedGrade != null ? mine.assignedGrade : null,
      late: !!(mine && mine.late),
      attachments: mine && mine.assignmentSubmission && Array.isArray(mine.assignmentSubmission.attachments) ? mine.assignmentSubmission.attachments : [],
      shortAnswer: mine && mine.shortAnswerSubmission && typeof mine.shortAnswerSubmission.answer === "string" ? mine.shortAnswerSubmission.answer : "",
      // v42.37: lo que necesita el botón "Entregar" del portal del
      // alumno (el id numérico del curso, el id de la tarea y el id de
      // su entrega). Los 12 campos de antes quedan iguales.
      courseId: courseId,
      courseWorkId: w.id || "",
      submissionId: mine ? (mine.id || "") : "",
    };
  });
  return { ok: true, connected: true, matched: true, works };
});

// Desconecta Classroom: revoca el permiso en Google (si se puede) y
// borra la conexión guardada.
exports.disconnectClassroom = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const ref = db.collection("classroomConnections").doc(context.auth.uid);
  const snap = await ref.get();
  if (snap.exists && snap.data().refreshToken) {
    try {
      await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "token=" + encodeURIComponent(snap.data().refreshToken),
      });
    } catch (e) {
      console.log(`[classroom] No se pudo revocar el token en Google (la conexión se borra igual): ${e.message}`);
    }
  }
  await ref.delete();
  // El token guardado en memoria ya no sirve: se borra para que la
  // próxima llamada no lo reutilice (la lectura de la conexión en
  // getClassroomAccessToken ya lo detectaría, pero así no queda duda).
  classroomTokenCache.delete(context.auth.uid);
  return { connected: false };
});

// ---------- Conexión de Google del ALUMNO y entrega de tareas (v42.37) ----------
// El alumno entrega sus tareas desde el portal, sin salir a Classroom:
// conecta su propia cuenta de Google (la misma con la que está inscrito
// en el aula) y el servidor entrega por él con SU token.
//
// Por qué hacen falta funciones nuevas (y no sirve classroomProxy):
// classroomProxy solo lo pueden usar admin, gestora o maestros, y usa el
// token del que llama; un alumno NO puede pasar por ahí. Además el
// secreto del cliente de OAuth y el refresh token del alumno deben
// quedarse en el servidor: el navegador nunca ve ni el refresh token ni
// el token de acceso, igual que en la conexión de las maestras. Por eso
// hay callables propias del alumno (intercambio, estado, desconexión y
// entrega) y su propia colección studentClassroomConnections/{authUid}.
// La entrega (turnIn) solo la puede llamar el alumno dueño de la
// entrega, según la documentación de Google; el servidor la hace con el
// token del propio alumno, nunca con el de la maestra.
// Los alcances que pide el portal del alumno son solo
// classroom.coursework.me (entregar sus tareas) y drive.file (subir su
// archivo a su propio Drive). El alumno que nunca conecta no pierde
// nada: sigue con el botón "Abrir en Classroom" de antes.
//
// Cuenta correcta: la entrega se bloquea si el correo de Google
// conectado no es el de la ficha del alumno (email o accountEmail). La
// comprobación se hace en CADA entrega contra el perfil vivo de
// Classroom (userProfiles/me), no solo contra el correo guardado al
// conectar, así que si el alumno cambia de cuenta en Google el bloqueo
// sigue valiendo. Retirar la entrega (reclaim) NO se construye en esta
// versión: es un seguimiento aparte.

// Saca el id de un archivo de Drive de un enlace o de un id suelto.
// Formas aceptadas: drive.google.com/file/d/<ID>/...,
// drive.google.com/open?id=<ID>, docs.google.com/document|spreadsheets|
// presentation|forms/d/<ID>/... y el id suelto. "" si no es ninguna de
// esas (incluidos los enlaces a carpetas). Un texto suelto que parezca
// un id se devuelve tal cual y Drive lo verifica después.
function parseDriveFileId(linkOrId) {
  const s = String(linkOrId || "").trim();
  if (!s) return "";
  let m = /drive\.google\.com\/file\/d\/([A-Za-z0-9_-]+)/.exec(s);
  if (m) return m[1];
  m = /[?&]id=([A-Za-z0-9_-]+)/.exec(s);
  if (m && /drive\.google\.com/.test(s)) return m[1];
  m = /docs\.google\.com\/(?:document|spreadsheets|presentation|forms)\/d\/([A-Za-z0-9_-]+)/.exec(s);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(s)) return s;
  return "";
}

// Tamaño máximo del archivo que el alumno sube para entregar: 5 MB,
// igual que los comprobantes de pago.
const MAX_ENTREGAR_BYTES = 5 * 1024 * 1024;

// Valida el archivo que el alumno sube para entregar: foto o PDF, máx.
// 5 MB. Devuelve "" si está bien o el mensaje en español si no. El
// base64 llega sin el prefijo "data:...;base64,".
function validateStudentWorkFile(fileName, mimeType, base64) {
  const b64 = String(base64 || "");
  if (!b64) return "Elige un archivo para entregar.";
  const type = String(mimeType || "");
  const name = String(fileName || "");
  const okType = type.startsWith("image/") || type === "application/pdf"
    || /\.(pdf|jpg|jpeg|png|webp|heic)$/i.test(name);
  if (!okType) return "El archivo debe ser una foto o un PDF.";
  let bytes = -1;
  try { bytes = Buffer.from(b64, "base64").length; } catch (e) { bytes = -1; }
  if (bytes <= 0) return "El archivo no se pudo leer. Inténtalo de nuevo.";
  if (bytes > MAX_ENTREGAR_BYTES) return "El archivo es demasiado grande (máximo 5 MB).";
  return "";
}

// Mensaje en español para un fallo de Classroom al entregar, según el
// código HTTP de Google. El 403 casi siempre es un permiso que ya no
// sirve (hay que reconectar); el 404, una tarea que ya no existe.
function classroomSubmitErrorMessage(status) {
  if (status === 403) return "Classroom rechazó la entrega. Desconecta tu Google en Mi cuenta y vuelve a conectarlo con la cuenta con la que estás inscrito en Classroom, y vuelve a intentarlo.";
  if (status === 404) return "No se encontró la tarea en Classroom. Pídele a tu maestro que revise el enlace de Classroom del curso.";
  if (status === 401) return "Tu conexión con Google caducó. Desconecta tu Google en Mi cuenta y vuelve a conectarlo.";
  return "No se pudo entregar la tarea en Classroom. Inténtalo de nuevo.";
}

// Caché del token de acceso del ALUMNO (mismo patrón que
// classroomTokenCache, pero con su propia colección y su propio mapa:
// el token del alumno nunca se mezcla con el de un maestro).
const studentClassroomTokenCache = new Map(); // uid -> { refreshToken, token, expiresAt }
async function getStudentClassroomAccessToken(uid, forceRefresh) {
  const ref = db.collection("studentClassroomConnections").doc(uid);
  const snap = await ref.get();
  if (!snap.exists || !snap.data().refreshToken) {
    studentClassroomTokenCache.delete(uid);
    return null;
  }
  const refreshToken = snap.data().refreshToken;
  if (!forceRefresh) {
    const cached = studentClassroomTokenCache.get(uid);
    if (cached && cached.refreshToken === refreshToken && cached.expiresAt > Date.now()) {
      return cached.token;
    }
  }
  const { clientId, clientSecret } = classroomConfig();
  if (!clientId || !clientSecret) {
    throw new functions.https.HttpsError("failed-precondition", "La conexión con Classroom aún no está configurada en el servidor.");
  }
  let tokens;
  try {
    tokens = await googleTokenRequest({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
  } catch (e) {
    const msg = (e && e.message) || "";
    // Permiso revocado o inválido (invalid_grant): la conexión ya no
    // sirve; se borra para que el portal pida conectar de nuevo. Un
    // fallo temporal (red, Google caído) NO borra la conexión.
    if (/invalid_grant/i.test(msg)) {
      console.log(`[student-classroom] El permiso guardado ya no sirve, se borra la conexión: ${msg}`);
      await ref.delete();
      studentClassroomTokenCache.delete(uid);
      return null;
    }
    console.error(`[student-classroom] No se pudo renovar el token de ${uid}: ${msg}`);
    throw new functions.https.HttpsError("internal", "No se pudo renovar la conexión con Google Classroom. Intenta de nuevo.");
  }
  studentClassroomTokenCache.set(uid, {
    refreshToken,
    token: tokens.access_token,
    expiresAt: Date.now() + Math.max(0, (tokens.expires_in || 3600) - 60) * 1000,
  });
  return tokens.access_token;
}

// Cambia el código de autorización del ALUMNO por un permiso permanente
// y lo guarda en studentClassroomConnections/{uid}. Espejo de
// exchangeClassroomCode (mismo cliente de OAuth, mismos pasos): el
// correo guardado es el de la cuenta de Google que se conectó, leído de
// su perfil de Classroom. El token de acceso NUNCA se devuelve al
// navegador.
exports.exchangeStudentClassroomCode = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const code = data && typeof data.code === "string" ? data.code.trim() : "";
  if (!code) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el código de autorización de Google.");
  }
  const { clientId, clientSecret } = classroomConfig();
  if (!clientId || !clientSecret) {
    throw new functions.https.HttpsError("failed-precondition", "La conexión con Classroom aún no está configurada en el servidor.");
  }
  let tokens;
  try {
    tokens = await googleTokenRequest({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: "postmessage",
    });
  } catch (e) {
    throw new functions.https.HttpsError("invalid-argument", "Google no aceptó el código de autorización. Intenta conectar de nuevo.");
  }
  if (!tokens.refresh_token) {
    throw new functions.https.HttpsError("failed-precondition", "Google no devolvió un permiso permanente. Quita el acceso al portal en tu cuenta de Google y vuelve a conectar.");
  }
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials(tokens);
  let email = "";
  try {
    const classroom = google.classroom({ version: "v1", auth: oauth2 });
    const profile = await classroom.userProfiles.get({ userId: "me" });
    email = (profile.data && profile.data.emailAddress) || "";
  } catch (e) {
    console.log(`[student-classroom] No se pudo leer el correo de la cuenta de Classroom: ${e.message}`);
  }
  await db.collection("studentClassroomConnections").doc(context.auth.uid).set({
    refreshToken: tokens.refresh_token,
    email,
    connectedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { connected: true, email };
});

// Estado de la conexión de Google del alumno: renueva el token en EL
// SERVIDOR y devuelve {connected:true, email}. El token NUNCA sale del
// servidor. Sin conexión guardada devuelve {connected:false}.
exports.getStudentClassroomConnection = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const accessToken = await getStudentClassroomAccessToken(context.auth.uid);
  if (!accessToken) {
    return { connected: false };
  }
  const connSnap = await db.collection("studentClassroomConnections").doc(context.auth.uid).get();
  const email = (connSnap.exists && connSnap.data().email) || "";
  return { connected: true, email };
});

// Desconecta el Google del alumno: revoca el permiso en Google (si se
// puede) y borra la conexión guardada. Espejo de disconnectClassroom.
exports.disconnectStudentClassroom = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const ref = db.collection("studentClassroomConnections").doc(context.auth.uid);
  const snap = await ref.get();
  if (snap.exists && snap.data().refreshToken) {
    try {
      await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "token=" + encodeURIComponent(snap.data().refreshToken),
      });
    } catch (e) {
      console.log(`[student-classroom] No se pudo revocar el token en Google (la conexión se borra igual): ${e.message}`);
    }
  }
  await ref.delete();
  studentClassroomTokenCache.delete(context.auth.uid);
  return { connected: false };
});

// Entrega la tarea de un alumno en Classroom desde el portal.
// Métodos (los dos, a elección del alumno):
//   (a) subir archivo: {fileName, mimeType, fileBase64} — el servidor
//       lo sube al Drive del alumno con su token y luego lo adjunta;
//   (b) enlace de Drive: {driveLink} o {driveFileId} — el servidor
//       comprueba que el archivo existe en el Drive de esa cuenta y lo
//       adjunta.
// Después adjunta (modifyAttachments) y entrega (turnIn) con el token
// del propio alumno. Devuelve {ok:true, turnedIn:true, driveFileId} o
// {ok:true, alreadyTurnedIn:true} si ya estaba entregada.
exports.submitStudentWork = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const studentId = data && typeof data.studentId === "string" ? data.studentId.trim() : "";
  const courseWorkId = data && typeof data.courseWorkId === "string" ? data.courseWorkId.trim() : "";
  let submissionId = data && typeof data.submissionId === "string" ? data.submissionId.trim() : "";
  const courseIdGiven = data && typeof data.courseId === "string" ? data.courseId.trim() : "";
  if (!studentId || !courseWorkId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta la tarea que quieres entregar.");
  }
  const studentSnap = await db.collection("students").doc(studentId).get();
  if (!studentSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const st = studentSnap.data() || {};
  const callerUid = context.auth.uid;
  // Solo el propio alumno puede entregar: turnIn solo lo puede llamar
  // el alumno dueño de la entrega (Google lo exige), así que ni el
  // maestro ni el admin ni la gestora pueden entregar por él.
  if (st.authUid !== callerUid) {
    throw new functions.https.HttpsError("permission-denied", "Solo el propio alumno puede entregar su tarea.");
  }
  if (st.archived === true) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  // El id del curso de Classroom: el que manda el portal, o el del
  // enlace del curso (misma derivación que getStudentClassroomWork).
  let courseId = normalizeClassroomCourseId(courseIdGiven);
  if (!courseId) {
    let classroomUrl = (st.teacherClassroomUrl || "").trim();
    if (st.courseId) {
      const courseSnap = await db.collection("courses").doc(st.courseId).get();
      const courseUrl = courseSnap.exists ? ((courseSnap.data() || {}).classroomUrl || "").trim() : "";
      if (courseUrl) classroomUrl = courseUrl;
    }
    const m = /classroom\.google\.com\/c\/([A-Za-z0-9_-]+)/.exec(classroomUrl || "");
    if (!m) {
      throw new functions.https.HttpsError("failed-precondition", "Este curso aún no tiene Classroom enlazado. Pídele a tu maestro que lo enlace.");
    }
    courseId = normalizeClassroomCourseId(m[1]);
  }
  let token = await getStudentClassroomAccessToken(callerUid);
  if (!token) {
    throw new functions.https.HttpsError("failed-precondition", "Conecta tu Google en Mi cuenta para entregar desde el portal.");
  }
  // Llamada a Classroom con el token del alumno; ante un 401 se renueva
  // una sola vez y se reintenta (igual que getStudentClassroomWork).
  const classroomCall = async (path, method, body) => {
    const doFetch = async (tok) => {
      const res = await fetch("https://classroom.googleapis.com/v1" + path, {
        method: method || "GET",
        headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      let payload = {};
      const text = await res.text();
      if (text) { try { payload = JSON.parse(text); } catch (e) { payload = {}; } }
      return { status: res.status, data: payload };
    };
    let out = await doFetch(token);
    if (out.status === 401) {
      const token2 = await getStudentClassroomAccessToken(callerUid, true);
      if (token2) {
        token = token2;
        out = await doFetch(token);
      }
    }
    return out;
  };
  // Quién es este alumno en Classroom: su perfil trae su userId y su
  // correo. El correo es la comprobación de cuenta: debe ser el de su
  // ficha (email o accountEmail); si conectó con otra cuenta de Google,
  // no se entrega nada.
  const profileRes = await classroomCall("/userProfiles/me", "GET");
  if (profileRes.status !== 200) {
    throw new functions.https.HttpsError("internal", classroomSubmitErrorMessage(profileRes.status));
  }
  const profile = profileRes.data || {};
  const profileEmail = (profile.emailAddress || "").trim();
  const fichaEmail = (st.email || st.accountEmail || "").trim();
  if (fichaEmail && profileEmail && normEmail(profileEmail) !== normEmail(fichaEmail)) {
    throw new functions.https.HttpsError("failed-precondition",
      "Conectaste Google con " + profileEmail + ", pero tu cuenta del portal es " + fichaEmail + ". Desconecta tu Google en Mi cuenta y vuelve a conectarlo con " + fichaEmail + ".");
  }
  // La entrega: si el portal no mandó su id (tarea sin entrega listada),
  // se pide la del alumno con userId=me. Sea cual sea el origen, se lee
  // y se comprueba que sea suya y que no esté ya entregada.
  if (!submissionId) {
    const listRes = await classroomCall("/courses/" + encodeURIComponent(courseId) + "/courseWork/" + encodeURIComponent(courseWorkId) + "/studentSubmissions?userId=me&pageSize=1", "GET");
    if (listRes.status !== 200) {
      throw new functions.https.HttpsError("internal", classroomSubmitErrorMessage(listRes.status));
    }
    const found = (Array.isArray(listRes.data.studentSubmissions) ? listRes.data.studentSubmissions : [])[0] || null;
    if (!found || !found.id) {
      throw new functions.https.HttpsError("not-found", "No se encontró tu entrega en Classroom. Pídele a tu maestro que revise tu inscripción en el aula.");
    }
    submissionId = found.id;
  }
  const subPath = "/courses/" + encodeURIComponent(courseId) + "/courseWork/" + encodeURIComponent(courseWorkId) + "/studentSubmissions/" + encodeURIComponent(submissionId);
  const subRes = await classroomCall(subPath, "GET");
  if (subRes.status === 404) {
    throw new functions.https.HttpsError("not-found", "No se encontró tu entrega en Classroom. Pídele a tu maestro que revise tu inscripción en el aula.");
  }
  if (subRes.status !== 200) {
    throw new functions.https.HttpsError("internal", classroomSubmitErrorMessage(subRes.status));
  }
  const submission = subRes.data || {};
  if (profile.id && submission.userId && submission.userId !== profile.id) {
    throw new functions.https.HttpsError("permission-denied", "Esa entrega no es tuya.");
  }
  if (submission.state === "TURNED_IN") {
    return { ok: true, alreadyTurnedIn: true };
  }
  // El adjunto: archivo subido desde el teléfono o enlace de Drive.
  const driveLink = data && typeof data.driveLink === "string" ? data.driveLink.trim() : "";
  const driveFileIdGiven = data && typeof data.driveFileId === "string" ? data.driveFileId.trim() : "";
  let driveFileId = driveFileIdGiven || parseDriveFileId(driveLink);
  const hasFile = data && typeof data.fileBase64 === "string" && data.fileBase64.trim() !== "";
  if (!hasFile && !driveFileId) {
    throw new functions.https.HttpsError("invalid-argument", "Elige un archivo o pega un enlace de Drive para entregar.");
  }
  const { clientId, clientSecret } = classroomConfig();
  const driveFor = (tok) => {
    const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
    oauth2.setCredentials({ access_token: tok });
    return google.drive({ version: "v3", auth: oauth2 });
  };
  if (hasFile) {
    const fileErr = validateStudentWorkFile(data.fileName, data.mimeType, data.fileBase64);
    if (fileErr) {
      throw new functions.https.HttpsError("invalid-argument", fileErr);
    }
    const buffer = Buffer.from(String(data.fileBase64), "base64");
    const fileName = String(data.fileName || "Tarea").trim() || "Tarea";
    const mimeType = String(data.mimeType || "application/octet-stream");
    const upload = async (tok) => driveFor(tok).files.create({
      resource: { name: fileName, mimeType },
      media: { mimeType, body: Readable.from(buffer) },
      fields: "id",
    });
    let created;
    try {
      created = await upload(token);
    } catch (e) {
      if (e && e.code === 401) {
        const token2 = await getStudentClassroomAccessToken(callerUid, true);
        if (!token2) throw new functions.https.HttpsError("failed-precondition", "Conecta tu Google en Mi cuenta para entregar desde el portal.");
        token = token2;
        try { created = await upload(token); }
        catch (e2) { throw new functions.https.HttpsError("internal", "No se pudo subir el archivo a tu Drive. Inténtalo de nuevo."); }
      } else {
        throw new functions.https.HttpsError("internal", "No se pudo subir el archivo a tu Drive. Inténtalo de nuevo.");
      }
    }
    driveFileId = (created && created.data && created.data.id) || "";
    if (!driveFileId) {
      throw new functions.https.HttpsError("internal", "No se pudo subir el archivo a tu Drive. Inténtalo de nuevo.");
    }
  } else {
    // El enlace debe ser un archivo real en el Drive de ESTA cuenta:
    // se comprueba antes de adjuntarlo para no entregar un enlace roto.
    const verify = async (tok) => driveFor(tok).files.get({ fileId: driveFileId, fields: "id,name,mimeType" });
    try {
      await verify(token);
    } catch (e) {
      if (e && e.code === 401) {
        const token2 = await getStudentClassroomAccessToken(callerUid, true);
        if (!token2) throw new functions.https.HttpsError("failed-precondition", "Conecta tu Google en Mi cuenta para entregar desde el portal.");
        token = token2;
        try { await verify(token); }
        catch (e2) { throw new functions.https.HttpsError("invalid-argument", "No se pudo abrir ese enlace de Drive con tu cuenta de Google. Revisa que sea el enlace de un archivo y que hayas conectado con tu cuenta."); }
      } else {
        throw new functions.https.HttpsError("invalid-argument", "No se pudo abrir ese enlace de Drive con tu cuenta de Google. Revisa que sea el enlace de un archivo y que hayas conectado con tu cuenta.");
      }
    }
  }
  // Adjuntar el archivo y entregar: las dos escrituras van con el token
  // del propio alumno, que es el único que puede entregar su tarea.
  const attachRes = await classroomCall(subPath + ":modifyAttachments", "POST", { addAttachments: [{ driveFile: { id: driveFileId } }] });
  if (attachRes.status !== 200) {
    throw new functions.https.HttpsError("failed-precondition", classroomSubmitErrorMessage(attachRes.status));
  }
  const turnInRes = await classroomCall(subPath + ":turnIn", "POST", {});
  if (turnInRes.status !== 200) {
    throw new functions.https.HttpsError("failed-precondition", classroomSubmitErrorMessage(turnInRes.status));
  }
  return { ok: true, turnedIn: true, driveFileId };
});

// ---------- Inscripción en Classroom al dar de alta (v42.23, flujo v42.30) ----------
// Cuando se da de alta a un alumno, el portal le manda la INVITACIÓN
// al curso de Google Classroom de su maestra, con el correo de la ficha.
// El alumno queda inscrito cuando ACEPTA la invitación (en su correo o
// en Classroom). Es MEJOR ESFUERZO: la ficha ya quedó creada antes de
// llamar aquí; si esto falla, el motivo queda guardado en la ficha
// (classroomEnrollError) y la ficha muestra el botón "Agregar a
// Classroom" para reintentarlo. El alta NUNCA se deshace por un fallo
// de Classroom.
//
// v42.30 — CAUSA RAÍZ del 403 "Classroom rechazó la invitación."
// (caso real: Miss Adriana, aula 902362571312): el botón usaba el ALTA
// DIRECTA (POST /courses/{id}/students), que Google SOLO permite a los
// administradores de dominio. Una maestra NO puede dar de alta directa:
// debe INVITAR (POST /v1/invitations), igual que lo hace a mano en
// Classroom → Personas. Por eso el alta directa siempre devolvía 403
// "The caller does not have permission" aunque el alcance
// classroom.rosters estuviera presente, el token estuviera fresco y la
// cuenta fuera la correcta — y por eso la invitación manual sí
// funcionaba. El flujo ahora reconcilia contra el aula real (¿ya está
// inscrito? ¿ya tiene invitación pendiente?) y luego invita; la ficha
// se marca inscrita en cuanto el alumno ya está dentro del aula.
//
// PERMISO (hay que reconectar): invitar alumnos exige el alcance
// classroom.rosters, que se agrega a CLASSROOM_SCOPES en el HTML de
// maestros. Los tokens guardados ANTES de v42.23 NO lo tienen: la maestra
// debe desconectar y volver a conectar Classroom UNA SOLA VEZ (igual que
// con drive.readonly en v42.15). Un 403 sin ese alcance se distingue
// con tokeninfo para pedir la reconexión en vez de un error genérico.
// Y un 403 CON el alcance ya no dice solo "Classroom rechazó la
// invitación": dice qué cuenta está conectada y que hay que reconectar
// con la cuenta que sí es maestra del aula.
//
// El curso de Classroom se resuelve del enlace guardado en
// teachers/{uid}.classroomLinks[courseId] (el que se edita en Maestros);
// si ahí no hay, se usa courses/{courseId}.classroomUrl, igual que hace
// el cliente en Mis alumnos. El token que invita es el de LA MAESTRA
// del alumno (classroomConnections/{teacherUid}), no el de quien llama:
// el admin o la gestora dan de alta alumnos de otras maestras y su propio
// token no puede invitar en el curso de otra maestra.
//
// SEGURIDAD: solo admin, gestora o la maestra de la ficha. Un alumno que
// ya está inscrito (o que ya tiene invitación pendiente) cuenta como
// éxito y no se duplica la invitación.
const CLASSROOM_ROSTER_SCOPE = "https://www.googleapis.com/auth/classroom.rosters";

// BEGIN-V42-23-CLASSROOM-AUTOENROLL-HELPERS
// Helpers puros del alta en Classroom (sin Firestore): se prueban en Node
// en test-v42-23-classroom-autoenroll.js extrayendo este bloque tal cual.
// Extrae el segmento <ID> de una URL de Classroom
// (https://classroom.google.com/c/<ID>). Ese segmento es el ID numérico
// codificado en base64: quien lo mande a la API debe normalizarlo con
// normalizeClassroomCourseId (la API solo acepta el número). "" si no
// es una URL válida.
function classroomCourseIdFromLink(link) {
  const m = String(link || "").match(/classroom\.google\.com\/(?:u\/\d+\/)?c\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : "";
}
// Motivo de Google en el cuerpo de un error de la API (p. ej. "The
// caller does not have permission"). "" si no hay.
function classroomErrorDetail(body) {
  return body && typeof body === "object" && body.error && body.error.message ? String(body.error.message) : "";
}
// Qué significa la respuesta de GET /courses/{id}/students/{email}
// (pura): 200 = ya es alumno del curso; 404 = no es alumno (o el curso
// no existe: el detalle dice "@CourseNotFound"); 401 = la conexión
// caducó; 403 = la cuenta conectada no puede ver la lista del curso;
// otro código = error de Classroom con el motivo de Google.
function classroomStudentGetOutcome(status, body) {
  const s = Number(status) || 0;
  if (s === 200) return { found: true };
  if (s === 404) return { found: false };
  if (s === 401) return { expired: true };
  if (s === 403) return { forbidden: true };
  const detail = classroomErrorDetail(body);
  return { ok: false, reason: "Classroom no pudo revisar si el alumno ya está inscrito" + (detail ? ": " + detail : " (código " + s + ").") };
}
// Qué significa la respuesta de POST /v1/invitations (pura):
// 200/201 = invitación creada; 409 = ya hay una invitación para ese
// alumno y curso (o ya tiene el rol); 401 = la conexión caducó;
// 403 = la cuenta conectada no puede invitar en este curso (hay que
// comprobar el alcance con tokeninfo); 412 = el alumno ya tiene el rol
// o uno mayor, o su cuenta está inhabilitada; otro código = rechazo de
// Classroom con el motivo que devolvió Google.
function classroomInviteOutcome(status, body) {
  const s = Number(status) || 0;
  if (s === 200 || s === 201) return { ok: true, already: false };
  if (s === 409) return { ok: true, already: true };
  if (s === 401) return { expired: true };
  if (s === 403) return { forbidden: true, needsScopeCheck: true };
  const detail = classroomErrorDetail(body);
  return { ok: false, reason: "Classroom rechazó la invitación" + (detail ? ": " + detail : " (código " + s + ").") };
}
// END-V42-23-CLASSROOM-AUTOENROLL-HELPERS

// ¿El token de acceso trae el alcance de inscripción en Classroom? Se
// pregunta a tokeninfo solo cuando Classroom responde 403, para distinguir
// "falta el permiso, hay que reconectar" de "la invitación fue rechazada".
async function classroomTokenHasRosterScope(accessToken) {
  try {
    const res = await fetch("https://oauth2.googleapis.com/tokeninfo?access_token=" + encodeURIComponent(accessToken));
    if (!res.ok) return null;
    const data = await res.json();
    const scopes = String((data && data.scope) || "").split(/\s+/);
    return scopes.includes(CLASSROOM_ROSTER_SCOPE);
  } catch (e) {
    return null;
  }
}

// Alcance de escritura para crear aulas (cursos) en Classroom (v42.26):
// el de solo lectura (classroom.courses.readonly) no basta. Los tokens
// guardados ANTES de v42.26 NO lo tienen: cada maestra debe desconectar
// y volver a conectar Classroom UNA SOLA VEZ (igual que con
// classroom.rosters en v42.23). Si el token no lo trae, el servidor
// devuelve el error pidiendo la reconexión y la tarjeta de la clase
// muestra el motivo con el botón "Crear aula en Classroom".
const CLASSROOM_COURSES_SCOPE = "https://www.googleapis.com/auth/classroom.courses";

// ¿El token de acceso trae el alcance de crear aulas en Classroom? Se
// pregunta a tokeninfo solo cuando Classroom responde 403, para distinguir
// "falta el permiso, hay que reconectar" de "la creación fue rechazada".
async function classroomTokenHasCoursesScope(accessToken) {
  try {
    const res = await fetch("https://oauth2.googleapis.com/tokeninfo?access_token=" + encodeURIComponent(accessToken));
    if (!res.ok) return null;
    const data = await res.json();
    const scopes = String((data && data.scope) || "").split(/\s+/);
    return scopes.includes(CLASSROOM_COURSES_SCOPE);
  } catch (e) {
    return null;
  }
}

// Alcance de escritura para crear temas en Classroom (v42.41): el de
// solo lectura (classroom.topics.readonly) no basta. Los tokens
// guardados ANTES del 30 nov 2026 NO lo tienen: cada maestra debe
// desconectar y volver a conectar Classroom UNA SOLA VEZ (igual que con
// classroom.rosters en v42.23 y classroom.courses en v42.26). Si el
// token no lo trae, el servidor devuelve needsReconnect=true y el
// portal muestra el motivo con el botón "Reconectar Classroom".
const CLASSROOM_TOPICS_SCOPE = "https://www.googleapis.com/auth/classroom.topics";

// Alcances concedidos del token de acceso, según tokeninfo (v42.45).
// Devuelve la lista, o null si no se pudo consultar. Sirve para que el
// portal muestre si el permiso de calificar está concedido, sin adivinar.
async function classroomTokenScopes(accessToken) {
  try {
    const res = await fetch("https://oauth2.googleapis.com/tokeninfo?access_token=" + encodeURIComponent(accessToken));
    if (!res.ok) return null;
    const data = await res.json();
    return String((data && data.scope) || "").split(/\s+/).filter(Boolean);
  } catch (e) {
    return null;
  }
}

// ¿El token de acceso trae el alcance de crear temas en Classroom? Se
// pregunta a tokeninfo solo cuando Classroom responde 403 al crear un
// tema, para distinguir "falta el permiso, hay que reconectar" de "la
// creación fue rechazada" (p. ej. la cuenta conectada no es maestra
// del aula).
async function classroomTokenHasTopicsScope(accessToken) {
  const scopes = await classroomTokenScopes(accessToken);
  if (scopes === null) return null;
  return scopes.includes(CLASSROOM_TOPICS_SCOPE);
}

exports.addStudentToClassroom = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const docId = data && typeof data.studentId === "string" ? data.studentId.trim() : "";
  if (!docId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el alumno.");
  }
  const studentRef = db.collection("students").doc(docId);
  const studentSnap = await studentRef.get();
  if (!studentSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Ese alumno no existe.");
  }
  const st = studentSnap.data() || {};
  const callerUid = context.auth.uid;
  const [crAdminSnap, crManagerSnap] = await Promise.all([
    db.collection("admins").doc(callerUid).get(),
    db.collection("managers").doc(callerUid).get(),
  ]);
  if (!crAdminSnap.exists && !crManagerSnap.exists && st.teacherId !== callerUid) {
    throw new functions.https.HttpsError("permission-denied", "Solo el administrador, la gestora o el maestro de este alumno puede inscribirlo en Classroom.");
  }
  // El correo para Classroom es el de la ficha ("Correo (Classroom)")
  // y, si no tiene, el de la cuenta vinculada. Sin correo no hay a quién
  // inscribir: el alta NO se deshace, solo queda el aviso en la ficha.
  const email = String(st.email || st.accountEmail || "").trim().toLowerCase();
  if (!email) {
    const reason = "El alumno no tiene correo registrado: escribe su correo de Classroom en la ficha (Editar) y vuelve a intentarlo.";
    await studentRef.update({ classroomEnrollError: reason, classroomEnrollErrorAt: admin.firestore.FieldValue.serverTimestamp() });
    throw new functions.https.HttpsError("failed-precondition", reason);
  }
  // Enlace del aula de Classroom: PRIMERO el guardado en la propia
  // clase del alumno (v42.27: por código de clase o por creación
  // automática), luego el del maestro para este curso, luego el del
  // curso (mismo orden que el cliente en Mis alumnos). Si la clase ya
  // tiene classroomId, se usa directo sin pasar por el enlace.
  const teacherUid = String(st.teacherId || "");
  if (!teacherUid) {
    const reason = "La ficha no tiene maestra: no se puede saber a qué curso de Classroom inscribirlo.";
    await studentRef.update({ classroomEnrollError: reason, classroomEnrollErrorAt: admin.firestore.FieldValue.serverTimestamp() });
    throw new functions.https.HttpsError("failed-precondition", reason);
  }
  let link = "";
  let courseId = "";
  const classId = String(st.classId || "");
  if (classId) {
    const classSnap = await db.collection("classes").doc(classId).get();
    if (classSnap.exists) {
      const cl = classSnap.data() || {};
      const cid = String(cl.classroomId || "").trim();
      if (cid) courseId = cid;
      else link = String(cl.classroomLink || "").trim();
    }
  }
  if (!courseId && !link) {
    const teacherSnap = await db.collection("teachers").doc(teacherUid).get();
    if (teacherSnap.exists) link = String(((teacherSnap.data() || {}).classroomLinks || {})[st.courseId] || "");
  }
  if (!courseId && !link && st.courseId) {
    const courseSnap = await db.collection("courses").doc(st.courseId).get();
    if (courseSnap.exists) link = String((courseSnap.data() || {}).classroomUrl || "");
  }
  if (!courseId) courseId = classroomCourseIdFromLink(link);
  if (!courseId) {
    const reason = "El curso no está enlazado a Classroom: el administrador debe poner el enlace del curso de Classroom en Maestros (columna Classroom por curso).";
    await studentRef.update({ classroomEnrollError: reason, classroomEnrollErrorAt: admin.firestore.FieldValue.serverTimestamp() });
    throw new functions.https.HttpsError("failed-precondition", reason);
  }
  // v42.28: la API de Classroom solo acepta el ID numérico del curso;
  // el enlace web trae ese número codificado en base64 (p. ej.
  // ODgzMzYxNzgxNzQx = 883361781741). Se normaliza el ID ya resuelto
  // (cubra la clase, el maestro o el curso; un classroomId viejo
  // guardado en base64 también se corrige aquí). Si ya es numérico es
  // no-op; si no se puede decodificar, se usa tal cual.
  courseId = normalizeClassroomCourseId(courseId);
  // El token es el de la maestra del alumno, no el de quien llama.
  let accessToken = null;
  try {
    accessToken = await getClassroomAccessToken(teacherUid);
  } catch (e) {
    // getClassroomAccessToken ya distingue permiso revocado (borra la
    // conexión y devuelve null) de fallo temporal (lanza). Un error con
    // código propio (p. ej. falta la configuración) se pasa tal cual.
    if (e && e.code) throw e;
    throw new functions.https.HttpsError("internal", "No se pudo renovar la conexión con Google Classroom. Intenta de nuevo.");
  }
  if (!accessToken) {
    const reason = "La maestra no tiene Classroom conectado: debe conectar su Classroom en Mis clases → Classroom.";
    await studentRef.update({ classroomEnrollError: reason, classroomEnrollErrorAt: admin.firestore.FieldValue.serverTimestamp() });
    throw new functions.https.HttpsError("failed-precondition", reason);
  }
  // v42.30: la maestra NO puede dar de alta directa (POST
  // /courses/{id}/students): Google solo deja el alta directa a los
  // administradores de dominio; la maestra DEBE invitar (POST
  // /v1/invitations), igual que lo hace a mano en Classroom → Personas
  // (por eso la invitación manual sí funcionó y el botón no: el botón
  // usaba el método prohibido para maestras). El alta directa devolvía
  // 403 "The caller does not have permission" aunque el alcance
  // classroom.rosters estuviera presente y la cuenta fuera la correcta.
  // Por eso el flujo ahora es: reconciliar contra el aula real y luego
  // invitar. El alumno queda inscrito cuando ACEPTA la invitación; la
  // reconciliación (paso 1) marca la ficha en cuanto ya está dentro.
  const studentsUrl = "https://classroom.googleapis.com/v1/courses/" + encodeURIComponent(courseId) + "/students/" + encodeURIComponent(email);
  const markEnrolled = async () => {
    await studentRef.update({
      classroomEnrolled: true,
      classroomEnrolledAt: admin.firestore.FieldValue.serverTimestamp(),
      classroomEnrolledEmail: email,
      classroomEnrollError: admin.firestore.FieldValue.delete(),
      classroomEnrollErrorAt: admin.firestore.FieldValue.delete(),
    });
  };
  const clearEnrollError = async () => {
    await studentRef.update({
      classroomEnrollError: admin.firestore.FieldValue.delete(),
      classroomEnrollErrorAt: admin.firestore.FieldValue.delete(),
    });
  };
  const failWithReason = async (reason) => {
    await studentRef.update({ classroomEnrollError: reason, classroomEnrollErrorAt: admin.firestore.FieldValue.serverTimestamp() });
    throw new functions.https.HttpsError("failed-precondition", reason);
  };
  // 403 con el correo de la cuenta conectada (guardado en
  // classroomConnections/{teacherUid} al conectar): sin ese dato, el
  // admin y la maestra no pueden saber si la cuenta conectada es la
  // que sí es maestra del aula. El correo se lee solo cuando hace
  // falta, para no gastar una lectura en el camino feliz.
  const notTeacherReason = async (detail) => {
    let connectedEmail = "";
    try {
      const connSnap = await db.collection("classroomConnections").doc(teacherUid).get();
      connectedEmail = (connSnap.exists && connSnap.data().email) || "";
    } catch (e) { /* sin correo, el mensaje sigue siendo claro */ }
    return "Classroom no permite invitar con la cuenta conectada en el portal"
      + (connectedEmail ? " (" + connectedEmail + ")" : "")
      + ": esa cuenta no es maestra del aula " + courseId
      + (detail ? " (" + detail + ")" : "")
      + ". Desconecta y vuelve a conectar Classroom en Mis clases → Classroom con la cuenta de Google que sí es maestra del aula.";
  };
  const expiredReason = "La conexión con Classroom caducó: la maestra debe volver a conectar su Classroom en Mis clases → Classroom.";
  const callApi = async (url, opts, token) => {
    const res = await fetch(url, {
      ...opts,
      headers: { ...(opts.headers || {}), Authorization: "Bearer " + token },
    });
    let payload = {};
    const text = await res.text();
    if (text) {
      try { payload = JSON.parse(text); } catch (e) { payload = { error: text.slice(0, 500) }; }
    }
    return { status: res.status, data: payload };
  };
  // Ante un 401 se pide un token nuevo y se reintenta una sola vez,
  // igual que classroomProxy.
  const callApiRetry401 = async (url, opts) => {
    let out = await callApi(url, opts, accessToken);
    if (out.status === 401) {
      const token2 = await getClassroomAccessToken(teacherUid, true);
      if (token2) {
        accessToken = token2;
        out = await callApi(url, opts, token2);
      }
    }
    return out;
  };
  // 1. ¿El alumno ya está inscrito en el aula? (reconciliación: cubre
  // a quien ya aceptó una invitación manual y a quien entró con el
  // código del aula).
  const getOut = await callApiRetry401(studentsUrl, { method: "GET" });
  const getOutcome = classroomStudentGetOutcome(getOut.status, getOut.data);
  if (getOutcome.found) {
    await markEnrolled();
    return { ok: true, alreadyEnrolled: true, email, courseId };
  }
  if (getOut.status === 404 && /CourseNotFound/i.test(classroomErrorDetail(getOut.data))) {
    await failWithReason("El curso de Classroom no existe: el aula pudo haberse borrado. Revisa el enlace del curso en Maestros (columna Classroom por curso).");
  }
  if (getOutcome.forbidden) {
    await failWithReason(await notTeacherReason(classroomErrorDetail(getOut.data)));
  }
  if (getOutcome.expired) {
    await failWithReason(expiredReason);
  }
  if (getOutcome.reason) {
    await failWithReason(getOutcome.reason);
  }
  // 2. ¿Ya tiene una invitación pendiente? (cubre a quien la maestra
  // invitó a mano: no se duplica la invitación y el botón deja de
  // fallar; solo falta que el alumno acepte).
  const listOut = await callApiRetry401(
    "https://classroom.googleapis.com/v1/invitations?courseId=" + encodeURIComponent(courseId) + "&userId=" + encodeURIComponent(email) + "&pageSize=10",
    { method: "GET" }
  );
  if (listOut.status === 200) {
    const invs = Array.isArray((listOut.data || {}).invitations) ? listOut.data.invitations : [];
    if (invs.length > 0) {
      await clearEnrollError();
      return { ok: true, invited: true, alreadyInvited: true, email, courseId };
    }
  } else if (listOut.status === 403) {
    await failWithReason(await notTeacherReason(classroomErrorDetail(listOut.data)));
  } else if (listOut.status === 401) {
    await failWithReason(expiredReason);
  }
  // (Otro código en la lista: no se sabe si hay invitación; el POST de
  // abajo lo dirá con su 409.)
  // 3. Invitar al alumno (el método que Google sí permite a la maestra).
  const invOut = await callApiRetry401("https://classroom.googleapis.com/v1/invitations", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ courseId, userId: email, role: "STUDENT" }),
  });
  const invOutcome = classroomInviteOutcome(invOut.status, invOut.data);
  if (invOutcome.ok) {
    if (invOutcome.already) {
      // 409: ya había invitación (carrera con el paso 2) o el alumno ya
      // tiene el rol: se vuelve a mirar la lista de alumnos para
      // distinguir inscrito de invitado.
      const again = await callApiRetry401(studentsUrl, { method: "GET" });
      if (classroomStudentGetOutcome(again.status, again.data).found) {
        await markEnrolled();
        return { ok: true, alreadyEnrolled: true, email, courseId };
      }
    }
    await clearEnrollError();
    return { ok: true, invited: true, alreadyInvited: !!invOutcome.already, email, courseId };
  }
  if (invOutcome.forbidden) {
    // 403: ¿falta el permiso de invitar (hay que reconectar) o la
    // cuenta conectada no es maestra del aula? tokeninfo lo distingue.
    const hasScope = await classroomTokenHasRosterScope(accessToken);
    const reason = hasScope === false
      ? "Falta el permiso para inscribir alumnos en Classroom: la maestra debe desconectar y volver a conectar Classroom en Mis clases → Classroom, una sola vez, para dar el permiso nuevo."
      : await notTeacherReason(classroomErrorDetail(invOut.data));
    await failWithReason(reason);
  }
  if (invOutcome.expired) {
    await failWithReason(expiredReason);
  }
  await failWithReason(invOutcome.reason || "Classroom rechazó la invitación.");
});

// ---------- Invitaciones pendientes a Classroom del alumno (v42.30) ----------
// El alumno ve en su portal si tiene una invitación pendiente al aula
// de Classroom de su maestra, con el botón "Ir a Classroom" para
// aceptarla AHÍ (en Classroom, no dentro del portal: aceptar una
// invitación exige las credenciales del propio alumno en Google y el
// portal de alumnos no conecta su Google — la app OAuth está en modo
// prueba y los alumnos verían el 403 de "acceso bloqueado").
//
// La callable solo usa el uid del auth (nunca uno que mande el
// cliente): busca las fichas activas de esa cuenta (authUid) y, por
// cada una, pregunta con el TOKEN DE LA MAESTRA (igual que
// addStudentToClassroom) si el alumno ya está dentro del aula
// (GET /courses/{id}/students/{email}) o tiene invitación pendiente
// (GET /v1/invitations?courseId&userId). Si ya está dentro, marca la
// ficha inscrita (la misma reconciliación de v42.30) y no hay aviso.
// Si la maestra no tiene Classroom conectado, el curso no se puede
// revisar o el correo falta, ese curso simplemente no aporta aviso
// (sin error visible: el portal se ve igual que antes). No crea
// invitaciones ni toca nada del flujo de la maestra.
async function checkStudentClassroomInvitation(st) {
  const email = String(st.email || st.accountEmail || "").trim().toLowerCase();
  const teacherUid = String(st.teacherId || "");
  if (!email || !teacherUid) return null;
  if (st.classroomEnrolled === true) return null; // ya está dentro: nada que avisar
  // Enlace del aula: mismo orden que addStudentToClassroom (clase →
  // maestra → curso).
  let link = "";
  let courseId = "";
  const classId = String(st.classId || "");
  if (classId) {
    const classSnap = await db.collection("classes").doc(classId).get();
    if (classSnap.exists) {
      const cl = classSnap.data() || {};
      const cid = String(cl.classroomId || "").trim();
      if (cid) courseId = cid;
      // El enlace se guarda aunque ya haya ID: es la URL completa
      // (con el código ?cjc=) que abre el aula en Classroom.
      if (!link) link = String(cl.classroomLink || "").trim();
    }
  }
  if (!courseId && !link) {
    const teacherSnap = await db.collection("teachers").doc(teacherUid).get();
    if (teacherSnap.exists) link = String(((teacherSnap.data() || {}).classroomLinks || {})[st.courseId] || "");
  }
  if (!courseId && !link && st.courseId) {
    const courseSnap = await db.collection("courses").doc(st.courseId).get();
    if (courseSnap.exists) link = String((courseSnap.data() || {}).classroomUrl || "");
  }
  if (!courseId) courseId = classroomCourseIdFromLink(link);
  if (!courseId) return null;
  courseId = normalizeClassroomCourseId(courseId);
  // El token es el de la maestra (igual que en addStudentToClassroom).
  // Sin conexión no hay nada que revisar: sin aviso y sin error.
  let accessToken = null;
  try {
    accessToken = await getClassroomAccessToken(teacherUid);
  } catch (e) {
    return null;
  }
  if (!accessToken) return null;
  const callApi = async (url, token) => {
    const res = await fetch(url, { method: "GET", headers: { Authorization: "Bearer " + token } });
    let payload = {};
    const text = await res.text();
    if (text) { try { payload = JSON.parse(text); } catch (e) { payload = {}; } }
    return { status: res.status, data: payload };
  };
  // Ante un 401 se pide un token nuevo y se reintenta una sola vez,
  // igual que en addStudentToClassroom.
  const callApiRetry401 = async (url) => {
    let out = await callApi(url, accessToken);
    if (out.status === 401) {
      const token2 = await getClassroomAccessToken(teacherUid, true).catch(() => null);
      if (token2) { accessToken = token2; out = await callApi(url, token2); }
    }
    return out;
  };
  // 1. ¿Ya está dentro del aula? (aceptó la invitación o entró con el
  // código). Si sí, se marca la ficha inscrita y no hay aviso.
  const studentsUrl = "https://classroom.googleapis.com/v1/courses/" + encodeURIComponent(courseId) + "/students/" + encodeURIComponent(email);
  const getOut = await callApiRetry401(studentsUrl);
  if (getOut.status === 200) {
    await db.collection("students").doc(st.id).update({
      classroomEnrolled: true,
      classroomEnrolledAt: admin.firestore.FieldValue.serverTimestamp(),
      classroomEnrolledEmail: email,
      classroomEnrollError: admin.firestore.FieldValue.delete(),
      classroomEnrollErrorAt: admin.firestore.FieldValue.delete(),
    });
    return null;
  }
  // 2. ¿Tiene invitación pendiente? Cualquier otro código (403, 404
  // del curso, etc.) significa que no se puede confirmar: sin aviso.
  const listOut = await callApiRetry401(
    "https://classroom.googleapis.com/v1/invitations?courseId=" + encodeURIComponent(courseId) + "&userId=" + encodeURIComponent(email) + "&pageSize=10"
  );
  if (listOut.status !== 200) return null;
  const invs = Array.isArray((listOut.data || {}).invitations) ? listOut.data.invitations : [];
  if (!invs.length) return null;
  // Nombres para el aviso y el enlace para abrir el aula.
  let courseName = "";
  if (st.courseId) {
    const courseSnap = await db.collection("courses").doc(st.courseId).get();
    if (courseSnap.exists) courseName = String((courseSnap.data() || {}).name || "");
  }
  let teacherName = String(st.teacherName || "").trim();
  if (!teacherName) {
    const teacherSnap = await db.collection("teachers").doc(teacherUid).get();
    if (teacherSnap.exists) teacherName = String((teacherSnap.data() || {}).name || "");
  }
  if (!link) {
    // Solo quedó el ID numérico: el enlace web es /c/<ID en base64 URL>.
    link = "https://classroom.google.com/c/" + Buffer.from(courseId).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  return { studentId: st.id, courseId, courseName, teacherName, classroomLink: link };
}

exports.getMyClassroomInvitations = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const myUid = context.auth.uid;
  const snap = await db.collection("students").where("authUid", "==", myUid).get();
  const fichas = [];
  snap.forEach(d => {
    const st = d.data() || {};
    if (st.active !== false && st.archived !== true) fichas.push({ id: d.id, ...st });
  });
  const invitations = [];
  for (const st of fichas) {
    // Un curso que no se puede revisar no tumba los demás: ese curso
    // simplemente no aporta aviso en esta carga.
    try {
      const found = await checkStudentClassroomInvitation(st);
      if (found) invitations.push(found);
    } catch (e) { /* sin aviso para ese curso */ }
  }
  return { invitations };
});

// BEGIN-V42-26-CLASSROOM-CREATE-COURSE-HELPERS
// Helpers puros de la creación del aula en Classroom (sin Firestore):
// se prueban en Node en test-v42-26-classroom-create-course.js
// extrayendo este bloque tal cual.
// Qué significa la respuesta de POST /courses (pura):
// 200/201 = aula creada; 401 = la conexión caducó; 403 = falta
// permiso (hay que comprobar el alcance con tokeninfo); otro código
// = rechazo de Classroom con el motivo que devolvió Google.
function classroomCreateCourseOutcome(status, body) {
  const s = Number(status) || 0;
  if (s === 200 || s === 201) return { ok: true };
  if (s === 401) return { ok: false, reason: "La conexión con Classroom caducó: la maestra debe volver a conectar su Classroom en Mis clases → Classroom." };
  if (s === 403) return { ok: false, needsScopeCheck: true };
  const detail = body && typeof body === "object" && body.error && body.error.message ? String(body.error.message) : "";
  return { ok: false, reason: "Classroom rechazó la creación del aula" + (detail ? ": " + detail : " (código " + s + ").") };
}
// END-V42-26-CLASSROOM-CREATE-COURSE-HELPERS

// BEGIN-V42-27-CLASS-CODE-HELPERS
// Helpers puros de los códigos de clase (sin Firestore): se prueban en
// Node en test-v42-27-class-codes.js extrayendo este bloque tal cual.
// Cada clase del portal tiene un código corto único (CLS-0001,
// secuencial como los GEC-NNNN de los alumnos, nunca reutilizado) que
// la maestra pega SOLO en el campo "Aula" de su aula en Classroom; el
// portal vincula el aula cuando el campo `room` del curso de Classroom
// es EXACTAMENTE ese código (sin espacios alrededor). "102 CLS-0001"
// NO vincula: el código va solo y reemplaza lo que hubiera antes en
// Aula. Si dos aulas tienen el mismo código exacto, no se vincula
// ninguna (hay que quitar el código de una).
function normalizeClassCodeServer(raw) {
  const s = String(raw == null ? "" : raw).trim().toUpperCase();
  if (!s) return "";
  const m = s.match(/^CLS-?0*(\d+)$/) || s.match(/^0*(\d+)$/);
  if (!m) return "";
  return "CLS-" + m[1].padStart(4, "0");
}
// Primer CLS-NNNN libre entre los códigos ya usados (el menor entero
// positivo no usado). Ignora valores que no son código.
function firstFreeClassCode(usedIds) {
  const used = new Set();
  (usedIds || []).forEach(v => {
    const m = String(v || "").match(/^CLS-(\d+)$/i);
    if (m) used.add(parseInt(m[1], 10));
  });
  let n = 1;
  while (used.has(n)) n++;
  return "CLS-" + String(n).padStart(4, "0");
}
// Coincidencia EXACTA por campo `room` (trim a ambos lados, igualdad
// estricta, sin "contiene"): {status:"matched", course} si UNA sola
// aula tiene room === código; {status:"ambiguous", courses} si dos o
// más; {status:"none"} si ninguna. courses: [{id, room, alternateLink}].
function matchClassroomByRoomCode(classCode, courses) {
  const code = String(classCode == null ? "" : classCode).trim();
  if (!code) return { status: "none", courses: [] };
  const hits = (courses || []).filter(c => c && String(c.room == null ? "" : c.room).trim() === code);
  if (hits.length === 1) return { status: "matched", course: hits[0] };
  if (hits.length > 1) return { status: "ambiguous", courses: hits };
  return { status: "none", courses: [] };
}
// END-V42-27-CLASS-CODE-HELPERS

// Crear el aula de Google Classroom de una clase (v42.26): al registrar
// la clase en Mis clases el portal crea el aula con el token de
// Classroom de la maestra (mismo mecanismo que addStudentToClassroom y
// classroomProxy). El aula se crea en la cuenta de Google de la
// maestra, no en la del administrador. Si la clase ya tiene un enlace
// manual (primero el guardado en la propia clase, luego
// teachers/{uid}.classroomLinks, luego courses/{id}.classroomUrl), se
// adopta ese aula en vez de crear una duplicada. El resultado queda
// guardado en la clase (classroomId/classroomLink) y, solo si estaba
// vacío, en teachers/{uid}.classroomLinks[courseId]; si algo falla, el
// motivo queda en la clase (classroomCreateError) y la tarjeta muestra
// el botón "Crear aula en Classroom" para reintentarlo.
// v42.27: la clase recibe su código único (CLS-NNNN) antes de tocar
// Classroom y el aula nueva nace con ese código en el campo Aula
// (room), para que la vinculación por código funcione desde el primer
// día.
exports.createClassroomCourse = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const classId = data && typeof data.classId === "string" ? data.classId.trim() : "";
  if (!classId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta la clase.");
  }
  const classRef = db.collection("classes").doc(classId);
  const classSnap = await classRef.get();
  if (!classSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Esa clase no existe.");
  }
  const cls = classSnap.data() || {};
  const callerUid = context.auth.uid;
  const [ccAdminSnap, ccManagerSnap] = await Promise.all([
    db.collection("admins").doc(callerUid).get(),
    db.collection("managers").doc(callerUid).get(),
  ]);
  if (!ccAdminSnap.exists && !ccManagerSnap.exists && cls.teacherId !== callerUid) {
    throw new functions.https.HttpsError("permission-denied", "Solo el administrador, la gestora o la maestra de esta clase puede crear su aula en Classroom.");
  }
  // Código de la clase (v42.27): si aún no tiene, se le asigna el
  // primer CLS-NNNN libre en una transacción (reserva en
  // classCodeClaims/{CLS-NNNN}, lápida como studentIdClaims: nunca se
  // reutiliza). Se asigna ANTES de tocar Classroom, así la clase tiene
  // su código aunque la creación del aula falle o ya tenga aula. Todas
  // las lecturas van antes que las escrituras (la transacción lo exige).
  let classCode = normalizeClassCodeServer(cls.classCode);
  if (!classCode) {
    classCode = await db.runTransaction(async (tx) => {
      const classesSnap = await tx.get(db.collection("classes"));
      const claimsSnap = await tx.get(db.collection("classCodeClaims"));
      const snap = await tx.get(classRef);
      const current = normalizeClassCodeServer((snap && snap.data() && snap.data().classCode) || "");
      if (current) return current; // otra llamada ya lo asignó: no duplicar
      const used = [];
      classesSnap.forEach(d => { const v = d.data() && d.data().classCode; if (v) used.push(String(v)); });
      claimsSnap.forEach(d => used.push(d.id));
      const code = firstFreeClassCode(used);
      tx.set(db.collection("classCodeClaims").doc(code), { classDocId: classId, createdAt: Date.now() });
      tx.set(classRef, { ...((snap && snap.data()) || {}), classCode: code });
      return code;
    });
    cls.classCode = classCode;
  }
  // Idempotente: si la clase ya tiene aula, no se crea otra.
  if (String(cls.classroomId || "").trim()) {
    return { ok: true, already: true, courseId: String(cls.classroomId), alternateLink: String(cls.classroomLink || "") };
  }
  const teacherUid = String(cls.teacherId || "");
  if (!teacherUid) {
    throw new functions.https.HttpsError("failed-precondition", "La clase no tiene maestra: no se puede saber en qué cuenta crear el aula.");
  }
  const courseId = String(cls.courseId || "");
  let courseName = "";
  if (courseId) {
    const courseSnap = await db.collection("courses").doc(courseId).get();
    if (courseSnap.exists) courseName = String((courseSnap.data() || {}).name || "");
  }
  // El label de la clase ya lleva el nombre del curso y el horario
  // ("Auxiliar Administrativo — Miércoles 20:00–22:00"): es el nombre
  // del aula; section es solo el nombre del curso.
  const label = String(cls.label || "").trim();
  const aulaName = label || courseName || "Clase";
  const section = courseName || "";
  const storeError = async (reason) => {
    await classRef.update({ classroomCreateError: reason, classroomCreateErrorAt: admin.firestore.FieldValue.serverTimestamp() });
  };
  // El token es el de la maestra de la clase, no el de quien llama.
  let accessToken = null;
  try {
    accessToken = await getClassroomAccessToken(teacherUid);
  } catch (e) {
    // getClassroomAccessToken ya distingue permiso revocado (borra la
    // conexión y devuelve null) de fallo temporal (lanza). Un error con
    // código propio (p. ej. falta la configuración) se pasa tal cual.
    if (e && e.code) throw e;
    throw new functions.https.HttpsError("internal", "No se pudo renovar la conexión con Google Classroom. Intenta de nuevo.");
  }
  if (!accessToken) {
    const reason = "La maestra no tiene Classroom conectado: debe conectar su Classroom en Mis clases → Classroom.";
    await storeError(reason);
    throw new functions.https.HttpsError("failed-precondition", reason);
  }
  // Enlace manual ya existente: PRIMERO el guardado en la propia clase
  // (v42.27: por código de clase o por creación automática), luego el
  // del maestro para este curso, luego el del curso. Se adopta el aula
  // en vez de crear una duplicada. Se comprueba que el aula exista en
  // Classroom con el token de la maestra; si el enlace está viejo, se
  // sigue a crear.
  let manualLink = String(cls.classroomLink || "").trim();
  if (!manualLink) {
    const teacherSnap = await db.collection("teachers").doc(teacherUid).get();
    if (teacherSnap.exists) manualLink = String(((teacherSnap.data() || {}).classroomLinks || {})[courseId] || "");
  }
  if (!manualLink && courseId) {
    const courseSnap = await db.collection("courses").doc(courseId).get();
    if (courseSnap.exists) manualLink = String((courseSnap.data() || {}).classroomUrl || "");
  }
  // v42.28: el GET de verificación y el classroomId que se guarda usan
  // el ID numérico (el enlace trae el número en base64 y la API solo
  // acepta el número; sin normalizar, el GET devolvía 404 aunque el
  // aula existiera).
  const manualCourseId = normalizeClassroomCourseId(classroomCourseIdFromLink(manualLink));
  if (manualCourseId) {
    const checkOnce = async (token) => {
      return fetch("https://classroom.googleapis.com/v1/courses/" + encodeURIComponent(manualCourseId), {
        headers: { Authorization: "Bearer " + token },
      });
    };
    let check = await checkOnce(accessToken);
    if (check.status === 401) {
      // El token ya no sirve: se pide uno nuevo y se reintenta una sola vez.
      const token2 = await getClassroomAccessToken(teacherUid, true);
      if (token2) { accessToken = token2; check = await checkOnce(token2); }
    }
    if (check.ok) {
      await classRef.update({
        classroomId: manualCourseId,
        classroomLink: manualLink,
        classroomCreatedAt: admin.firestore.FieldValue.serverTimestamp(),
        classroomCreateError: admin.firestore.FieldValue.delete(),
        classroomCreateErrorAt: admin.firestore.FieldValue.delete(),
      });
      // v42.51: rellenar teachers.classroomLinks[courseId] si estaba
      // vacío (la adopción no lo hacía y la columna salía vacía).
      try {
        const tSnap = await db.collection("teachers").doc(teacherUid).get();
        const cur = tSnap.exists ? String(((tSnap.data() || {}).classroomLinks || {})[courseId] || "") : "";
        if (!cur && manualLink) await db.collection("teachers").doc(teacherUid).update({ ["classroomLinks." + courseId]: manualLink });
      } catch (e) { /* best-effort */ }
      return { ok: true, adopted: true, courseId: manualCourseId, alternateLink: manualLink };
    }
    // El enlace manual no apunta a un aula visible: se crea una nueva.
  }
  const callOnce = async (token) => {
    // v42.27: el aula nace con el código de la clase en el campo Aula
    // (room), para que la vinculación por código funcione desde el
    // primer día sin que la maestra tenga que escribirlo.
    const createBody = { name: aulaName, section, ownerId: "me", courseState: "ACTIVE" };
    if (classCode) createBody.room = classCode;
    const res = await fetch("https://classroom.googleapis.com/v1/courses", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(createBody),
    });
    let payload = {};
    const text = await res.text();
    if (text) {
      try { payload = JSON.parse(text); } catch (e) { payload = { error: text.slice(0, 500) }; }
    }
    return { status: res.status, data: payload };
  };
  let out = await callOnce(accessToken);
  if (out.status === 401) {
    // El token ya no sirve: se pide uno nuevo y se reintenta una sola vez,
    // igual que classroomProxy.
    const token2 = await getClassroomAccessToken(teacherUid, true);
    if (token2) { accessToken = token2; out = await callOnce(token2); }
  }
  const outcome = classroomCreateCourseOutcome(out.status, out.data);
  if (outcome.needsScopeCheck) {
    // 403: ¿falta el permiso de crear aulas (hay que reconectar) o Google
    // rechazó la creación por otro motivo? tokeninfo lo distingue.
    const hasScope = await classroomTokenHasCoursesScope(accessToken);
    const reason = hasScope === false
      ? "Falta el permiso para crear aulas en Classroom: la maestra debe desconectar y volver a conectar Classroom en Mis clases → Classroom, una sola vez, para dar el permiso nuevo."
      : "Classroom rechazó la creación del aula.";
    await storeError(reason);
    throw new functions.https.HttpsError("failed-precondition", reason);
  }
  if (!outcome.ok) {
    const reason = outcome.reason || "Classroom rechazó la creación del aula.";
    await storeError(reason);
    throw new functions.https.HttpsError("failed-precondition", reason);
  }
  const newCourseId = String((out.data && out.data.id) || "");
  const newLink = String((out.data && out.data.alternateLink) || "");
  if (!newCourseId) {
    const reason = "Classroom no devolvió el aula creada.";
    await storeError(reason);
    throw new functions.https.HttpsError("failed-precondition", reason);
  }
  await classRef.update({
    classroomId: newCourseId,
    classroomLink: newLink,
    classroomCreatedAt: admin.firestore.FieldValue.serverTimestamp(),
    classroomCreateError: admin.firestore.FieldValue.delete(),
    classroomCreateErrorAt: admin.firestore.FieldValue.delete(),
  });
  // El enlace por curso de la maestra solo se llena si estaba vacío:
  // nunca se pisa un enlace manual existente.
  if (courseId && newLink) {
    const tSnap = await db.collection("teachers").doc(teacherUid).get();
    const existing = tSnap.exists ? String(((tSnap.data() || {}).classroomLinks || {})[courseId] || "") : "";
    if (!existing) {
      await db.collection("teachers").doc(teacherUid).update({ ["classroomLinks." + courseId]: newLink });
    }
  }
  return { ok: true, courseId: newCourseId, alternateLink: newLink, name: aulaName };
});

// Asignar códigos de clase a las clases que aún no tienen (v42.27,
// backfill): en orden de creación; los números no se reutilizan
// (lápidas en classCodeClaims, igual que studentIdClaims). Admin o
// gestora: todas las clases; maestra: solo las suyas. El cliente lo
// llama al cargar el gestor de clases cuando ve clases sin código.
// DESPLIEGUE: es una callable nueva y exige el permiso de invocador
// allUsers; la política de organización lo bloquea, así que la
// publicación debe quitar el candado temporalmente y restaurarlo, como
// en las vueltas anteriores.
exports.backfillClassCodes = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const uid = context.auth.uid;
  const [bfAdminSnap, bfManagerSnap] = await Promise.all([
    db.collection("admins").doc(uid).get(),
    db.collection("managers").doc(uid).get(),
  ]);
  const isAdmin = bfAdminSnap.exists || bfManagerSnap.exists;
  const assigned = await db.runTransaction(async (tx) => {
    const classesSnap = await tx.get(db.collection("classes"));
    const claimsSnap = await tx.get(db.collection("classCodeClaims"));
    const used = [];
    claimsSnap.forEach(d => used.push(d.id));
    const rows = [];
    classesSnap.forEach(d => {
      const v = d.data() || {};
      if (v.classCode) used.push(String(v.classCode));
      if (isAdmin || v.teacherId === uid) rows.push({ id: d.id, data: v });
    });
    // Orden de creación: las clases viejas reciben los códigos bajos.
    rows.sort((a, b) => ((a.data.createdAt || 0) - (b.data.createdAt || 0)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const out = [];
    for (const r of rows) {
      if (normalizeClassCodeServer(r.data.classCode)) continue; // nunca se reasigna
      const code = firstFreeClassCode(used);
      used.push(code);
      tx.set(db.collection("classCodeClaims").doc(code), { classDocId: r.id, createdAt: Date.now() });
      tx.set(db.collection("classes").doc(r.id), { ...(r.data || {}), classCode: code });
      out.push({ classId: r.id, classCode: code });
    }
    return out;
  });
  return { ok: true, assigned };
});

// Conexión de Google Calendar y enlaces fijos de Meet (clases).
// ----------------------------------------------------------------------
// Igual que Classroom y Drive: cada maestra conecta su cuenta de Google
// (flujo popup con redirect_uri postmessage) y estas funciones cambian el
// código por un permiso permanente (refresh token), que se guarda en
// calendarConnections/{uid}. Solo las Cloud Functions (Admin SDK) leen
// o escriben ahí: el portal nunca ve el refresh token. Con el permiso
// guardado, el portal genera el enlace fijo de Meet de cada clase
// directamente en el calendario de la maestra (createClassMeetEvent).
//
// Configuración (nunca hay secretos en este archivo ni en el repo):
//   firebase functions:config:set calendar.client_id="..." calendar.client_secret="..."
// El client_id y el client_secret son del cliente de OAuth "Portal
// Maestros – Calendario" creado en Google Cloud Console (ver
// CALENDAR_SETUP.md).
// TODO: crear el cliente OAuth de Calendario en la consola y configurar
// calendar.client_id / calendar.client_secret; sin ellos, conectar el
// calendario y generar enlaces devuelven "aún no está configurada".

function calendarConfig() {
  const cfg = functions.config().calendar || {};
  return { clientId: cfg.client_id || "", clientSecret: cfg.client_secret || "" };
}

// Días de la semana (0=Dom..6=Sáb, como en classes.days) a código RRULE.
const RRULE_DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
function daysToByDay(days) {
  return (Array.isArray(days) ? days : [])
    .filter(d => Number.isInteger(d) && d >= 0 && d <= 6)
    .sort((a, b) => a - b)
    .map(d => RRULE_DAYS[d])
    .join(",");
}

// Próxima fecha (YYYY-MM-DD) en la zona horaria de la clase (tz, IANA;
// por defecto America/Chihuahua) en la que cae una clase, a partir de
// `nowMs` (por defecto, ahora). Si hoy es día de clase y aún no empieza,
// es hoy; si no, el próximo día de clase.
function nextClassDate(days, startTime, nowMs, tz) {
  const valid = (Array.isArray(days) ? days : []).filter(d => Number.isInteger(d) && d >= 0 && d <= 6);
  if (!valid.length || !/^\d{2}:\d{2}$/.test(startTime || "")) return "";
  const zone = isValidTimeZone(tz) ? tz.trim() : DEFAULT_CLASS_TIMEZONE;
  const now = new Date(nowMs == null ? Date.now() : nowMs);
  const parts = {};
  for (const p of new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(now)) parts[p.type] = p.value;
  let h = parseInt(parts.hour || "0", 10);
  if (h === 24) h = 0; // medianoche puede venir como 24 con hour12:false
  const hm = h * 60 + parseInt(parts.minute || "0", 10);
  const [sh, sm] = startTime.split(":").map(n => parseInt(n, 10));
  const startMin = sh * 60 + sm;
  const y = parseInt(parts.year, 10), mo = parseInt(parts.month, 10), d = parseInt(parts.day, 10);
  const base = Date.UTC(y, mo - 1, d);
  const todayDow = new Date(base).getUTCDay();
  for (let i = 0; i < 8; i++) {
    const dow = (todayDow + i) % 7;
    if (!valid.includes(dow)) continue;
    if (i === 0 && hm >= startMin) continue; // hoy ya empezó: buscar el siguiente
    const dt = new Date(base + i * 86400000);
    return dt.getUTCFullYear() + "-" + String(dt.getUTCMonth() + 1).padStart(2, "0") + "-" + String(dt.getUTCDate()).padStart(2, "0");
  }
  return "";
}

// Cambia el código de autorización del portal por un permiso permanente
// y lo guarda en calendarConnections/{uid}. Solo la maestra autenticada
// puede llamar a esta función.
exports.exchangeCalendarCode = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const code = data && typeof data.code === "string" ? data.code.trim() : "";
  if (!code) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el código de autorización de Google.");
  }
  const { clientId, clientSecret } = calendarConfig();
  if (!clientId || !clientSecret) {
    throw new functions.https.HttpsError("failed-precondition", "La conexión con el calendario aún no está configurada en el servidor.");
  }
  let tokens;
  try {
    tokens = await googleTokenRequest({
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: "postmessage",
    });
  } catch (e) {
    throw new functions.https.HttpsError("invalid-argument", "Google no aceptó el código de autorización. Intenta conectar de nuevo.");
  }
  // Google solo devuelve el refresh token cuando la maestra acepta el
  // permiso por primera vez (el portal pide consentimiento siempre).
  if (!tokens.refresh_token) {
    throw new functions.https.HttpsError("failed-precondition", "Google no devolvió un permiso permanente. Quita el acceso al portal en tu cuenta de Google y vuelve a conectar.");
  }
  // El correo guardado es el de la cuenta de Google que se conectó,
  // leído de su calendario principal (su id ES el correo de esa
  // cuenta) — NO el correo de Firebase, que puede ser otro. Igual que
  // exchangeClassroomCode lee el correo real con userProfiles.get y
  // exchangeDriveCode con drive.about.get.
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials(tokens);
  let email = "";
  try {
    const calendar = google.calendar({ version: "v3", auth: oauth2 });
    const primary = await calendar.calendarList.get({ calendarId: "primary" });
    email = (primary.data && primary.data.id) || "";
  } catch (e) {
    console.log(`[calendar] No se pudo leer el correo de la cuenta del calendario: ${e.message}`);
  }
  await db.collection("calendarConnections").doc(context.auth.uid).set({
    refreshToken: tokens.refresh_token,
    email,
    connectedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return { email, connected: true };
});

// Renueva el token de acceso de la maestra con el permiso guardado en
// calendarConnections/{uid}. Devuelve el token nuevo, o null si no hay
// conexión guardada (o si el permiso ya no sirve: en ese caso la
// conexión se borra para que el portal pida conectar de nuevo). Un fallo
// temporal (red, Google caído) NO borra la conexión y lanza un error.
async function getCalendarAccessToken(uid) {
  const ref = db.collection("calendarConnections").doc(uid);
  const snap = await ref.get();
  if (!snap.exists || !snap.data().refreshToken) {
    return null;
  }
  const { clientId, clientSecret } = calendarConfig();
  if (!clientId || !clientSecret) {
    throw new functions.https.HttpsError("failed-precondition", "La conexión con el calendario aún no está configurada en el servidor.");
  }
  let tokens;
  try {
    tokens = await googleTokenRequest({
      grant_type: "refresh_token",
      refresh_token: snap.data().refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
  } catch (e) {
    const msg = (e && e.message) || "";
    // Permiso revocado o inválido (invalid_grant): la conexión ya no
    // sirve; se borra para que el portal pida conectar de nuevo. Un
    // fallo temporal (red, Google caído) NO borra la conexión.
    if (/invalid_grant/i.test(msg)) {
      console.log(`[calendar] El permiso guardado ya no sirve, se borra la conexión: ${msg}`);
      await ref.delete();
      return null;
    }
    throw new functions.https.HttpsError("internal", "No se pudo renovar la conexión con Google Calendar. Intenta de nuevo.");
  }
  return tokens.access_token;
}

// Desconecta el calendario: revoca el permiso en Google (si se puede) y
// borra la conexión guardada. Los eventos de Meet que ya se crearon en el
// calendario de la maestra NO se borran: son sus eventos.
exports.disconnectCalendar = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const ref = db.collection("calendarConnections").doc(context.auth.uid);
  const snap = await ref.get();
  if (snap.exists && snap.data().refreshToken) {
    try {
      await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "token=" + encodeURIComponent(snap.data().refreshToken),
      });
    } catch (e) {
      console.log(`[calendar] No se pudo revocar el token en Google (la conexión se borra igual): ${e.message}`);
    }
  }
  await ref.delete();
  return { connected: false };
});

// Guarda el enlace de Meet en las fichas de los alumnos de una clase
// (campo classMeetUrl): los que tienen classId de esa clase, y los
// alumnos viejos sin classId cuando esta clase es la clase por defecto
// de su (maestro, curso) — igual que la migración en lectura del portal.
async function propagateMeetUrlToStudents(teacherId, classId, cl, meetUrl) {
  const snap = await db.collection("students").where("teacherId", "==", teacherId).where("courseId", "==", cl.courseId).get();
  if (snap.empty) return;
  const classesSnap = await db.collection("classes").where("teacherId", "==", teacherId).get();
  const list = [];
  classesSnap.forEach(d => list.push({ id: d.id, ...d.data() }));
  const def = list.filter(c => c.courseId === cl.courseId && c.active !== false).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0] || null;
  const batch = db.batch();
  snap.forEach(d => {
    const st = d.data();
    const isMine = st.classId === classId || (!st.classId && def && def.id === classId);
    if (!isMine) return;
    batch.update(d.ref, { classMeetUrl: meetUrl });
  });
  await batch.commit();
}

// Genera el enlace fijo de Meet de una clase: crea en EL CALENDARIO DE
// LA MAESTRA un evento repetido cada semana (días y horario de la clase,
// zona America/Chihuahua) con Meet, y guarda el enlace en classes/{id}
// (meetUrl, meetEventId) y en las fichas de sus alumnos (classMeetUrl).
// Si la clase ya tiene enlace y no se pide force, devuelve el enlace que
// ya tiene sin crear otro evento (el enlace fijo no debe cambiar). Solo
// la maestra dueña de la clase o el admin pueden generarlo; el evento
// siempre se crea en el calendario de la maestra de la clase, nunca en
// el del admin.
exports.createClassMeetEvent = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const classId = data && typeof data.classId === "string" ? data.classId.trim() : "";
  if (!classId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta la clase.");
  }
  const force = !!(data && data.force === true);
  const classRef = db.collection("classes").doc(classId);
  const classSnap = await classRef.get();
  if (!classSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Esa clase no existe.");
  }
  const cl = classSnap.data();
  const teacherId = cl.teacherId || "";
  const isOwner = context.auth.uid === teacherId;
  if (!isOwner) {
    const adminSnap = await db.collection("admins").doc(context.auth.uid).get();
    if (!adminSnap.exists) {
      throw new functions.https.HttpsError("permission-denied", "Solo la maestra de la clase o el administrador pueden generar su enlace de Meet.");
    }
  }
  if (cl.meetUrl && !force) {
    return { meetUrl: cl.meetUrl, eventId: cl.meetEventId || "", existing: true };
  }
  const { clientId, clientSecret } = calendarConfig();
  if (!clientId || !clientSecret) {
    throw new functions.https.HttpsError("failed-precondition", "La conexión con el calendario aún no está configurada en el servidor.");
  }
  const connSnap = await db.collection("calendarConnections").doc(teacherId).get();
  if (!connSnap.exists || !connSnap.data().refreshToken) {
    throw new functions.https.HttpsError("failed-precondition", "La maestra aún no conectó su calendario de Google. Conéctalo en Mi cuenta primero.");
  }
  const days = Array.isArray(cl.days) ? cl.days : [];
  const byDay = daysToByDay(days);
  if (!byDay) {
    throw new functions.https.HttpsError("invalid-argument", "La clase no tiene días definidos.");
  }
  if (!cl.startTime || !cl.endTime) {
    throw new functions.https.HttpsError("invalid-argument", "La clase no tiene horario definido.");
  }
  // La zona horaria del evento es la de la clase: la manda el cliente
  // (la zona guardada en la clase) y si no viene o no es válida se usa
  // la del documento de la clase; las clases viejas sin zona usan
  // America/Chihuahua. El evento se crea en esa zona, no en una fija.
  const classTz = classTimezoneOfServer(cl);
  const sentTz = data && typeof data.timezone === "string" ? data.timezone.trim() : "";
  const tz = isValidTimeZone(sentTz) ? sentTz : classTz;
  const firstDate = nextClassDate(days, cl.startTime, undefined, tz);
  if (!firstDate) {
    throw new functions.https.HttpsError("invalid-argument", "No se pudo calcular la primera fecha de la clase.");
  }
  let courseName = cl.courseId || "";
  try {
    const cSnap = await db.collection("courses").doc(cl.courseId).get();
    if (cSnap.exists) courseName = cSnap.data().name || courseName;
  } catch (e) { /* se usa el id del curso como nombre */ }
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials({ refresh_token: connSnap.data().refreshToken });
  const calendar = google.calendar({ version: "v3", auth: oauth2 });
  const summary = cl.label || courseName;
  let created;
  try {
    created = await calendar.events.insert({
      calendarId: "primary",
      conferenceDataVersion: 1,
      requestBody: {
        summary,
        description: "Clase de Gecatech — " + (cl.label || courseName) + ". Enlace fijo de Meet de la clase.",
        start: { dateTime: firstDate + "T" + cl.startTime + ":00", timeZone: tz },
        end: { dateTime: firstDate + "T" + cl.endTime + ":00", timeZone: tz },
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=" + byDay],
        conferenceData: { createRequest: { requestId: "gecatech-" + classId + "-" + Date.now(), conferenceSolutionKey: { type: "hangoutsMeet" } } },
      },
    });
  } catch (e) {
    throw new functions.https.HttpsError("internal", "No se pudo crear el evento en el calendario de la maestra: " + (e.message || e.code || e));
  }
  const ev = (created && created.data) || {};
  const meetUrl = ev.hangoutLink || "";
  if (!meetUrl) {
    throw new functions.https.HttpsError("internal", "Google creó el evento pero no devolvió el enlace de Meet.");
  }
  await classRef.update({ meetUrl, meetEventId: ev.id || "" });
  await propagateMeetUrlToStudents(teacherId, classId, cl, meetUrl);
  return { meetUrl, eventId: ev.id || "", existing: false };
});

// Elimina el enlace de Meet de una clase: borra en EL CALENDARIO DE
// LA MAESTRA el evento repetido que creó createClassMeetEvent (por su
// meetEventId guardado) y limpia meetUrl/meetEventId de classes/{id} y
// classMeetUrl de las fichas de sus alumnos (los alumnos dejan de ver
// el botón para entrar). Solo la maestra dueña de la clase o el admin
// pueden eliminarlo. Si el evento ya no existe en Google (404) se trata
// como ya borrado. Si la maestra ya no tiene el calendario conectado
// (o el servidor no tiene la config) no se puede borrar el evento en
// Google: los campos se limpian igual y se devuelve una advertencia,
// nunca un error duro, para que un enlace muerto no siga mostrándose.
exports.deleteClassMeetEvent = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const classId = data && typeof data.classId === "string" ? data.classId.trim() : "";
  if (!classId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta la clase.");
  }
  const classRef = db.collection("classes").doc(classId);
  const classSnap = await classRef.get();
  if (!classSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Esa clase no existe.");
  }
  const cl = classSnap.data();
  const teacherId = cl.teacherId || "";
  const isOwner = context.auth.uid === teacherId;
  if (!isOwner) {
    const adminSnap = await db.collection("admins").doc(context.auth.uid).get();
    if (!adminSnap.exists) {
      throw new functions.https.HttpsError("permission-denied", "Solo la maestra de la clase o el administrador pueden eliminar su enlace de Meet.");
    }
  }
  const eventId = (cl.meetEventId || "").trim();
  // Sin evento guardado (enlace pegado a mano o ya limpio): solo limpiar
  // los campos y propagar; no hay nada que borrar en Google.
  if (!eventId) {
    await classRef.update({ meetUrl: "", meetEventId: "" });
    await propagateMeetUrlToStudents(teacherId, classId, cl, "");
    return { deleted: false };
  }
  const { clientId, clientSecret } = calendarConfig();
  const connSnap = await db.collection("calendarConnections").doc(teacherId).get();
  const hasConn = !!(connSnap.exists && connSnap.data().refreshToken);
  if (!clientId || !clientSecret || !hasConn) {
    // Sin acceso al calendario no se puede borrar el evento en Google,
    // pero el enlace se limpia igual para que los alumnos no vean un
    // botón muerto; el evento puede quedar huérfano en el calendario.
    await classRef.update({ meetUrl: "", meetEventId: "" });
    await propagateMeetUrlToStudents(teacherId, classId, cl, "");
    return { deleted: false, warning: "La maestra ya no tiene el calendario conectado, así que el evento pudo quedar en su calendario de Google. El enlace ya no se muestra a los alumnos; si el evento sigue apareciendo, bórrelo en el calendario de Google." };
  }
  const oauth2 = new google.auth.OAuth2(clientId, clientSecret);
  oauth2.setCredentials({ refresh_token: connSnap.data().refreshToken });
  const calendar = google.calendar({ version: "v3", auth: oauth2 });
  try {
    await calendar.events.delete({ calendarId: "primary", eventId });
  } catch (e) {
    const code = (e && e.code) || (e && e.response && e.response.status);
    if (code === 404) {
      // El evento ya no existe en Google: se trata como ya borrado.
    } else {
      throw new functions.https.HttpsError("internal", "No se pudo borrar el evento en el calendario de la maestra: " + (e.message || e.code || e));
    }
  }
  await classRef.update({ meetUrl: "", meetEventId: "" });
  await propagateMeetUrlToStudents(teacherId, classId, cl, "");
  return { deleted: true };
});

// Elimina una clase (el documento en classes/{id}). Solo la maestra
// dueña de la clase o el administrador pueden eliminarla. Si la clase
// tiene alumnos inscritos (alguna ficha con classId == classId) se
// rechaza: primero hay que mover o dar de baja a esos alumnos. Solo se
// borra el documento de la clase: el evento de Meet en el calendario de
// la maestra NO se toca (eso es deleteClassMeetEvent, una acción aparte
// y explícita), y las fichas de los alumnos tampoco se borran.
exports.deleteClass = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const classId = data && typeof data.classId === "string" ? data.classId.trim() : "";
  if (!classId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta la clase.");
  }
  const classRef = db.collection("classes").doc(classId);
  const classSnap = await classRef.get();
  if (!classSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Esa clase no existe.");
  }
  const cl = classSnap.data() || {};
  const teacherId = cl.teacherId || "";
  const isOwner = context.auth.uid === teacherId;
  if (!isOwner) {
    const adminSnap = await db.collection("admins").doc(context.auth.uid).get();
    if (!adminSnap.exists) {
      throw new functions.https.HttpsError("permission-denied", "Solo la maestra de la clase o el administrador pueden eliminar la clase.");
    }
  }
  const studentsSnap = await db.collection("students").where("classId", "==", classId).limit(1).get();
  if (!studentsSnap.empty) {
    throw new functions.https.HttpsError("failed-precondition", "No se puede eliminar la clase porque tiene alumnos inscritos. Mueve o da de baja a sus alumnos primero.");
  }
  await classRef.delete();
  return { deleted: true };
});

// ---------- Resolución de ID de alumno en el servidor ----------
// El cliente de una maestra solo ve a sus propios alumnos (sus reglas
// de lectura no le dejan consultar toda la escuela), así que su revisión
// de duplicados no cubre los IDs de otras maestras: dos maestras podían
// dar de alta alumnos con el mismo GEC-NNNN y cada una veía su ID como
// libre. Esta callable resuelve el ID contra TODA la escuela con el
// Admin SDK y, si está ocupado, devuelve el primer GEC-NNNN libre. Solo
// LEE IDs: nunca escribe alumnos. Puede llamarla cualquier usuario
// autenticado del portal (maestro, gestora o admin); no concede nada: la
// escritura sigue autorizada por las reglas de Firestore y por el
// cliente. DESPLIEGUE: es una callable nueva y exige el permiso de
// invocador allUsers; la política de organización lo bloquea, así que la
// publicación debe quitar el candado temporalmente y restaurarlo, como
// en las vueltas anteriores.

// BEGIN-RESOLVE-STUDENT-ID-HELPERS
// Normaliza un ID de alumno igual que el cliente ("gec-1", "1" ->
// "GEC-0001"; inválido -> "").
function normalizeStudentIdServer(raw) {
  const s = String(raw == null ? "" : raw).trim().toUpperCase();
  if (!s) return "";
  const m = s.match(/^GEC-?0*(\d+)$/) || s.match(/^0*(\d+)$/);
  if (!m) return "";
  return "GEC-" + m[1].padStart(4, "0");
}
// Primer GEC-NNNN libre entre los IDs ya usados (el menor entero
// positivo no usado). Ignora valores que no son ID.
function firstFreeStudentId(usedIds) {
  const used = new Set();
  (usedIds || []).forEach(v => {
    const m = String(v || "").match(/^GEC-(\d+)$/i);
    if (m) used.add(parseInt(m[1], 10));
  });
  let n = 1;
  while (used.has(n)) n++;
  return "GEC-" + String(n).padStart(4, "0");
}
// Resuelve un ID deseado contra las fichas de toda la escuela (rows:
// { id, studentId } leídas con el Admin SDK). Devuelve { taken,
// studentId }: studentId es el deseado si está libre, o el primer libre
// si lo tiene otro alumno. excludeDocId es la ficha que se está editando
// (su propio ID no es duplicado). El ID de la ficha editada sigue
// contando como usado al buscar el primer libre: nadie más debe
// recibirlo.
function resolveStudentIdAgainst(rows, desiredId, excludeDocId) {
  const desired = normalizeStudentIdServer(desiredId);
  const used = [];
  let taken = false;
  (rows || []).forEach(r => {
    if (!r) return;
    const nid = normalizeStudentIdServer(r.studentId);
    if (!nid) return;
    used.push(nid);
    if (nid === desired && r.id !== excludeDocId) taken = true;
  });
  if (!taken) return { taken: false, studentId: desired };
  return { taken: true, studentId: firstFreeStudentId(used) };
}
// ---------- Alta transaccional de alumno (quinta vuelta, 2026-11-26) ----------
// La resolución (resolveStudentIdAgainst) y la escritura iban en dos
// pasos separados: dos altas al mismo instante podían recibir el mismo
// primer libre. Aquí el alta misma se hace en el servidor, en una
// transacción: la lectura de IDs y la creación de la ficha van juntas, y
// el ID asignado se reserva en studentIdClaims/{GEC-NNNN} dentro de la
// misma transacción. Dos transacciones que apunten al mismo primer libre
// chocan al escribir el mismo documento de reserva: una reintenta y toma
// el siguiente libre. La reserva queda como lápida: si una ficha se borra
// directo en Firestore, su ID no se reutiliza (las constancias usan el ID
// como llave; reutilizarlo podría jalar los datos de otro alumno).
const STUDENT_DIPLOMA_STATES = ["pendiente", "en_curso", "completado"];
const STUDENT_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Días en español, mismo orden que el cliente (DAYS_ES).
const DAYS_ES_SERVER = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"];
// Etiqueta de la clase ("Martes 20:00–22:00"): misma lógica que
// classScheduleText del cliente, para que la ficha nazca con la misma
// etiqueta que escribía el portal.
function classLabelForServer(days, startTime, endTime) {
  const sorted = [...(Array.isArray(days) ? days : [])].filter(d => d >= 0 && d <= 6)
    .sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  const names = sorted.map(d => DAYS_ES_SERVER[d]);
  let dayPart = "";
  if (names.length === 1) dayPart = names[0];
  else if (names.length === 2) dayPart = names[0] + " y " + names[1];
  else if (names.length > 2) dayPart = names.slice(0, -1).join(", ") + " y " + names[names.length - 1];
  return (dayPart + " " + (startTime || "") + "–" + (endTime || "")).trim();
}
function asTrimmedString(v) {
  return typeof v === "string" ? v.trim() : (v == null ? "" : String(v).trim());
}
// Valida los datos del formulario "Dar de alta a un alumno" (los mismos
// campos que el cliente escribía directo en Firestore). Devuelve
// { ok: false, error } o { ok: true, value } con los datos normalizados:
// desiredStudentId es el ID que el usuario escribió o el portal sugirió
// (la transacción lo resuelve al primer libre si está ocupado).
function validateStudentCreateData(data) {
  const d = (data && typeof data === "object") ? data : {};
  const name = asTrimmedString(d.name);
  if (!name) return { ok: false, error: "Escribe el nombre del alumno." };
  const email = asTrimmedString(d.email).toLowerCase();
  if (email && !STUDENT_EMAIL_RE.test(email)) return { ok: false, error: "Escribe un correo válido o déjalo vacío." };
  const courseId = asTrimmedString(d.courseId);
  if (!courseId) return { ok: false, error: "Elige el curso del alumno." };
  const teacherId = asTrimmedString(d.teacherId);
  if (!teacherId) return { ok: false, error: "Elige el maestro del alumno." };
  const classId = asTrimmedString(d.classId);
  if (!classId) return { ok: false, error: "Elige la clase del alumno." };
  const generation = (typeof d.generation === "string") ? parseInt(d.generation, 10) : d.generation;
  if (!Number.isInteger(generation) || generation <= 0) return { ok: false, error: "Escribe la generación del alumno (año de graduación, ej. 2027)." };
  const desiredStudentId = normalizeStudentIdServer(d.desiredStudentId);
  if (!desiredStudentId) return { ok: false, error: "Escribe un ID de alumno válido (ej. GEC-0001)." };
  let currentWeek = null;
  if (d.currentWeek !== undefined && d.currentWeek !== null && d.currentWeek !== "") {
    const w = (typeof d.currentWeek === "string") ? parseInt(d.currentWeek, 10) : d.currentWeek;
    if (!Number.isInteger(w) || w < 0) return { ok: false, error: "La semana actual no es válida." };
    currentWeek = w;
  }
  const diplomas = {};
  const rawDiplomas = (d.diplomas && typeof d.diplomas === "object" && !Array.isArray(d.diplomas)) ? d.diplomas : {};
  for (const k of Object.keys(rawDiplomas)) {
    const v = rawDiplomas[k];
    if (typeof v !== "string" || !STUDENT_DIPLOMA_STATES.includes(v)) return { ok: false, error: "El estado de diplomado no es válido." };
    diplomas[k] = v;
  }
  const startDate = asTrimmedString(d.startDate);
  if (startDate && !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) return { ok: false, error: "La fecha de inicio no es válida." };
  return {
    ok: true,
    value: {
      name, curp: asTrimmedString(d.curp), phone: asTrimmedString(d.phone), email,
      startDate, generation, desiredStudentId, courseId, teacherId, classId,
      currentWeek, diplomas,
    },
  };
}
// ¿Puede esta persona dar de alta a un alumno? Replica la regla create
// de students en firestore.rules: admin o gestora en cualquiera; una
// maestra solo con teacherId == su uid y courseId en sus cursos.
// caller: { uid, isAdmin, isManager, teacherCourses }.
function canCreateStudent(caller, v) {
  if (!caller || !caller.uid) return false;
  if (caller.isAdmin || caller.isManager) return true;
  if (v.teacherId !== caller.uid) return false;
  return Array.isArray(caller.teacherCourses) && caller.teacherCourses.includes(v.courseId);
}
// Arma la ficha tal como la escribía el cliente (mismos campos):
// classLabel y classMeetUrl se derivan del documento de la clase (la
// clase se valida antes de la transacción). La zona horaria de la
// clase también viaja denormalizada (classTimezone): es lo que usa el
// portal del alumno para convertir la hora de clase a su zona.
// createdAt es número (ms), igual que lo escribía el cliente con
// Date.now().
function buildStudentDoc(v, assignedId, classInfo) {
  const doc = {
    name: v.name, curp: v.curp, phone: v.phone, email: v.email,
    studentId: assignedId, courseId: v.courseId, teacherId: v.teacherId,
    startDate: v.startDate, generation: v.generation, active: true,
    diplomas: v.diplomas, classId: classInfo.classId,
    classLabel: classInfo.classLabel, createdAt: Date.now(),
    classTimezone: classInfo.classTimezone || DEFAULT_CLASS_TIMEZONE,
  };
  if (classInfo.classMeetUrl) doc.classMeetUrl = classInfo.classMeetUrl;
  if (classInfo.classStartDate) doc.classStartDate = classInfo.classStartDate; // v42.51
  if (v.currentWeek !== null && v.currentWeek !== undefined) doc.currentClass = { week: v.currentWeek };
  return doc;
}
// END-RESOLVE-STUDENT-ID-HELPERS

exports.resolveStudentId = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  // Solo quien puede dar de alta alumnos puede consultar IDs (misma
  // regla que createStudent): antes cualquier usuario con sesión,
  // incluido un alumno, podía leer los IDs de toda la escuela.
  const [rsAdminSnap, rsManagerSnap, rsTeacherSnap] = await Promise.all([
    db.collection("admins").doc(context.auth.uid).get(),
    db.collection("managers").doc(context.auth.uid).get(),
    db.collection("teachers").doc(context.auth.uid).get(),
  ]);
  if (!rsAdminSnap.exists && !rsManagerSnap.exists && !rsTeacherSnap.exists) {
    throw new functions.https.HttpsError("permission-denied", "Solo un maestro, el administrador o la gestora puede consultar IDs de alumnos.");
  }
  const desired = normalizeStudentIdServer(data && data.studentId);
  if (!desired) {
    throw new functions.https.HttpsError("invalid-argument", "Escribe un ID de alumno válido (ej. GEC-0001).");
  }
  const excludeDocId = data && typeof data.excludeDocId === "string" ? data.excludeDocId.trim() : "";
  const snap = await db.collection("students").get();
  const rows = [];
  snap.forEach(d => {
    const v = d.data() && d.data().studentId;
    if (v) rows.push({ id: d.id, studentId: String(v) });
  });
  const r = resolveStudentIdAgainst(rows, desired, excludeDocId || null);
  return { ok: true, requested: desired, taken: r.taken, studentId: r.studentId };
});

// ---------- Alta transaccional de alumno (quinta vuelta, 2026-11-26) ----------
// El alta misma se hace en el servidor, en una sola operación atómica:
// la transacción lee los IDs de toda la escuela (fichas + reservas),
// toma el primer GEC-NNNN libre, crea la ficha y reserva el ID en
// studentIdClaims/{GEC-NNNN}. Dos altas al mismo instante apuntan al
// mismo primer libre, pero chocan al escribir el mismo documento de
// reserva: Firestore reintenta la segunda transacción, que ya ve el ID
// tomado y toma el siguiente. El cliente ya no escribe la ficha directo
// para el alta (la edición sigue con la vuelta 4). Sin respuesta del
// servidor no se crea nada: el cliente muestra el error y no guarda a
// ciegas.
exports.createStudent = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const v = validateStudentCreateData(data);
  if (!v.ok) {
    throw new functions.https.HttpsError("invalid-argument", v.error);
  }
  const f = v.value;
  const uid = context.auth.uid;
  const [adminSnap, managerSnap, teacherSnap] = await Promise.all([
    db.collection("admins").doc(uid).get(),
    db.collection("managers").doc(uid).get(),
    db.collection("teachers").doc(uid).get(),
  ]);
  const caller = {
    uid,
    isAdmin: adminSnap.exists,
    isManager: managerSnap.exists,
    teacherCourses: (teacherSnap.exists && Array.isArray(teacherSnap.data().courses)) ? teacherSnap.data().courses : [],
  };
  if (!canCreateStudent(caller, f)) {
    throw new functions.https.HttpsError("permission-denied", "No tienes permiso para dar de alta alumnos en este curso.");
  }
  // La clase debe existir y ser de este maestro y curso (el formulario
  // del portal solo ofrece esas; la regla create no la comprueba, así
  // que se valida aquí para no crear fichas huérfanas).
  const classSnap = await db.collection("classes").doc(f.classId).get();
  if (!classSnap.exists) {
    throw new functions.https.HttpsError("invalid-argument", "La clase elegida no existe.");
  }
  const cl = classSnap.data() || {};
  if (cl.teacherId !== f.teacherId || cl.courseId !== f.courseId) {
    throw new functions.https.HttpsError("invalid-argument", "La clase elegida no es de este maestro y curso.");
  }
  const classInfo = {
    classId: classSnap.id,
    classLabel: classLabelForServer(cl.days, cl.startTime, cl.endTime),
    classMeetUrl: String(cl.meetUrl || "").trim(),
    classTimezone: classTimezoneOfServer(cl),
    classStartDate: /^\d{4}-\d{2}-\d{2}$/.test(String(cl.startDate || "").slice(0, 10)) ? String(cl.startDate).slice(0, 10) : "", // v42.51
  };
  const result = await db.runTransaction(async (tx) => {
    const studentsSnap = await tx.get(db.collection("students"));
    const claimsSnap = await tx.get(db.collection("studentIdClaims"));
    const rows = [];
    studentsSnap.forEach(d => { const s = d.data() && d.data().studentId; if (s) rows.push({ id: d.id, studentId: String(s) }); });
    claimsSnap.forEach(d => rows.push({ id: "claim:" + d.id, studentId: d.id }));
    const r = resolveStudentIdAgainst(rows, f.desiredStudentId, null);
    const assignedId = r.studentId;
    const ref = db.collection("students").doc();
    tx.set(ref, buildStudentDoc(f, assignedId, classInfo));
    tx.set(db.collection("studentIdClaims").doc(assignedId), { studentDocId: ref.id, createdAt: Date.now(), createdBy: uid });
    return { docId: ref.id, studentId: assignedId, requested: f.desiredStudentId, skipped: r.taken };
  });
  return { ok: true, docId: result.docId, studentId: result.studentId, requested: result.requested, skipped: result.skipped };
});

// ---------- Carga masiva de alumnos con Excel (mejora 7, 2026-11-27) ----------
// Una planilla por clase: el cliente parsea el .xlsx en el navegador (el
// archivo nunca se sube a Storage ni a Functions) y llama UNA sola vez a
// bulkCreateStudents con las filas ya leídas. El servidor re-valida todo,
// comprueba duplicados dentro del curso, asigna los GEC-NNNN en UNA sola
// transacción (fichas + reservas studentIdClaims) y guarda la huella
// SHA-256 del lote en bulkUploads/{hash} para rechazar re-subidas. Solo
// se crean FICHAS (sin cuenta de acceso: sin authUid/accountEmail).
// DESPLIEGUE: es una callable nueva y exige el permiso de invocador
// allUsers; la política de organización lo bloquea, así que la
// publicación debe quitar el candado temporalmente y restaurarlo, como
// en las vueltas anteriores. CERO cambios en firestore.rules:
// bulkUploads solo la toca el servidor (Admin SDK) y el cliente nunca
// la lee. Límite: 200 filas por carga (2 escrituras por alumno + 1
// huella = 401 < 500 escrituras por transacción).

// BEGIN-BULK-UPLOAD-HELPERS
// Helpers puros de la carga masiva (sin Firestore): se prueban en Node
// en test-carga-masiva.js extrayendo este bloque tal cual. No dependen
// de nada fuera del bloque salvo crypto, firstFreeStudentId,
// resolveStudentIdAgainst y normalizeStudentIdServer (del bloque
// BEGIN-RESOLVE-STUDENT-ID-HELPERS, que el test extrae también).
const BULK_CURP_RE = /^[A-Z0-9]{18}$/;
const BULK_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BULK_MAX_ROWS = 200; // 2 escrituras por alumno + 1 huella: 401 < 500 por transacción.
const BULK_HEADERS = ["Nombre completo", "CURP", "Teléfono/WhatsApp", "Correo (Classroom)", "Fecha de inicio", "Generación"];
function bulkTrim(v) {
  return typeof v === "string" ? v.trim() : (v == null ? "" : String(v).trim());
}
// Teléfono a dígitos: se aceptan espacios, guiones y +52 (también el
// prefijo de larga distancia 044/045 y el 0 inicial del fijo viejo).
// "+52 656 123 4567", "044 656 123 4567" y "06561234567" -> "6561234567".
function bulkNormPhone(v) {
  let d = String(v == null ? "" : v).replace(/\D/g, "");
  if (d.length === 13 && d.startsWith("521")) d = d.slice(3);
  else if (d.length === 12 && d.startsWith("52")) d = d.slice(2);
  else if (d.length === 13 && (d.startsWith("044") || d.startsWith("045"))) d = d.slice(3);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return d;
}
// Fecha de inicio: celda de fecha de Excel (Date), serial de Excel
// (número) o texto AAAA-MM-DD. Vacía -> "". Inválida -> el texto tal
// cual, para que la validación la rechace con motivo (nunca se corrige
// en silencio: "15/03/2027" es error, no se reinterpreta).
function bulkNormStartDate(v) {
  if (v == null || v === "") return "";
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return "";
    const p = n => String(n).padStart(2, "0");
    return v.getFullYear() + "-" + p(v.getMonth() + 1) + "-" + p(v.getDate());
  }
  if (typeof v === "number") {
    if (!isFinite(v) || v < 1 || v > 60000) return String(v);
    const d = new Date(Math.round((v - 25569) * 86400 * 1000));
    const p = n => String(n).padStart(2, "0");
    return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate());
  }
  const s = bulkTrim(v);
  if (!s) return "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const y = +s.slice(0, 4), m = +s.slice(5, 7), dd = +s.slice(8, 10);
  const d = new Date(y, m - 1, dd);
  if (d.getFullYear() !== y || d.getMonth() !== m - 1 || d.getDate() !== dd) return s;
  return s;
}
// ¿Es una fecha real AAAA-MM-DD? (La canónica devuelve el texto tal
// cual cuando la fecha no existe, ej. 2027-02-30: el formato pasa el
// regex pero el día no existe, así que hay que comprobarlo aquí.)
function bulkIsRealYMD(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const y = +s.slice(0, 4), m = +s.slice(5, 7), dd = +s.slice(8, 10);
  const d = new Date(y, m - 1, dd);
  return d.getFullYear() === y && d.getMonth() === m - 1 && d.getDate() === dd;
}
// Fila tal como llega del cliente -> fila canónica (lo que se hashea y
// se valida). La generación queda como entero si son 4 dígitos, si no
// como texto, para que la validación la rechace con motivo.
function bulkCanonicalRow(raw) {
  const r = (raw && typeof raw === "object") ? raw : {};
  let generation = r.generation;
  if (typeof generation === "number") generation = Number.isInteger(generation) ? generation : String(generation);
  else generation = bulkTrim(generation);
  if (typeof generation === "string" && /^\d{4}$/.test(generation)) generation = parseInt(generation, 10);
  return {
    excelRow: (typeof r.excelRow === "number" && r.excelRow > 0) ? r.excelRow : 0,
    name: bulkTrim(r.name).replace(/\s+/g, " "),
    curp: bulkTrim(r.curp).toUpperCase(),
    phone: bulkNormPhone(r.phone),
    phoneHadDigits: bulkTrim(r.phone) !== "" && bulkNormPhone(r.phone) === "",
    email: bulkTrim(r.email).toLowerCase(),
    startDate: bulkNormStartDate(r.startDate),
    generation,
  };
}
// ¿La fila viene vacía (se salta, no es error)? Todas las celdas vacías.
function bulkRowIsEmpty(raw) {
  const r = (raw && typeof raw === "object") ? raw : {};
  return ["name", "curp", "phone", "email", "startDate", "generation"].every(k => bulkTrim(r[k]) === "");
}
// Nombre normalizado para comparar duplicados: sin mayúsculas, sin
// acentos y con un solo espacio ("María  López" == "MARIA LOPEZ").
function bulkNameKey(name) {
  return String(name || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}
// Valida UNA fila canónica (reglas de la planilla). Devuelve
// { ok: false, error } o { ok: true, value } con los datos listos para
// buildStudentDoc (salvo desiredStudentId, que lo asigna el planificador).
// La CURP es OBLIGATORIA en la planilla (en el alta individual no lo
// es): 18 caracteres [A-Z0-9]; inválida -> fila con error, no se corrige.
function validateBulkRow(c) {
  if (!c.name) return { ok: false, error: "Falta el nombre completo." };
  if (!c.curp) return { ok: false, error: "Falta la CURP." };
  if (!BULK_CURP_RE.test(c.curp)) return { ok: false, error: "La CURP debe tener 18 caracteres (letras y números en mayúsculas)." };
  if (c.phoneHadDigits) return { ok: false, error: "El teléfono no tiene dígitos válidos." };
  if (c.phone && c.phone.length !== 10) return { ok: false, error: "El teléfono debe tener 10 dígitos." };
  if (c.email && !BULK_EMAIL_RE.test(c.email)) return { ok: false, error: "El correo no es válido." };
  if (c.startDate && !bulkIsRealYMD(c.startDate)) return { ok: false, error: "La fecha de inicio debe ser AAAA-MM-DD o una fecha de Excel." };
  if (typeof c.generation !== "number" || !Number.isInteger(c.generation) || c.generation < 1000 || c.generation > 9999) return { ok: false, error: "La generación debe ser un año de 4 dígitos (ej. 2027)." };
  return {
    ok: true,
    value: {
      name: c.name, curp: c.curp, phone: c.phone, email: c.email,
      startDate: c.startDate, generation: c.generation,
      diplomas: {},
    },
  };
}
// Huella anti re-subida: SHA-256 del contenido normalizado de las filas
// + el contexto (curso, maestro, clase). La misma planilla en otra clase
// tiene otra huella; la misma planilla dos veces, la misma.
function bulkRowsHash(courseId, teacherId, classId, canonicalRows) {
  return crypto.createHash("sha256")
    .update(JSON.stringify({ courseId, teacherId, classId, rows: canonicalRows }))
    .digest("hex");
}
// Duplicados DENTRO del mismo curso (no global: Kevin está en dos
// cursos y Eribet es maestra y alumna). Los archivados cuentan: la
// ficha y el GEC se conservan. seen/existing: { curps:Set, names:Set,
// emails:Set } (emails con clave "correo|clase": mismo correo en otra
// clase del mismo curso SÍ se permite; en la misma clase, no).
// Devuelve el motivo o null.
function findBulkDuplicate(v, seen, existing, classId) {
  if (v.curp && (seen.curps.has(v.curp) || existing.curps.has(v.curp))) return "Ya existe un alumno con esa CURP en este curso.";
  const nk = bulkNameKey(v.name);
  if (nk && (seen.names.has(nk) || existing.names.has(nk))) return "Ya existe un alumno con ese nombre en este curso.";
  if (v.email) {
    const ek = v.email + "|" + classId;
    if (seen.emails.has(ek) || existing.emails.has(ek)) return "Ya existe un alumno con ese correo en esta clase.";
  }
  return null;
}
function bulkExistingSets(students) {
  const sets = { curps: new Set(), names: new Set(), emails: new Set() };
  (students || []).forEach(st => {
    if (!st) return;
    const curp = bulkTrim(st.curp).toUpperCase();
    if (curp) sets.curps.add(curp);
    const nk = bulkNameKey(st.name);
    if (nk) sets.names.add(nk);
    const em = bulkTrim(st.email).toLowerCase();
    // La clase del alumno existente: si no tiene classId, su correo
    // cuenta para todas las clases del curso (no se puede probar que
    // sea otra clase).
    if (em) sets.emails.add(em + "|" + (st.classId || ""));
  });
  return sets;
}
// Planifica el lote (puro, sin escribir): valida cada fila, comprueba
// duplicados contra los alumnos del curso y dentro del lote, y asigna
// los GEC correlativamente con firstFreeStudentId + resolveStudentIdAgainst
// (el primer libre, el siguiente, etc.; GEC-0001, GEC-0009 y GEC-0011 no
// se asignan porque sus reservas/lápidas ya están en usedIds). Las filas
// con error no entran en `seen`: no bloquean a una gemela válida posterior.
// usedIds: IDs ya usados (fichas + reservas studentIdClaims).
// existingStudents: alumnos del curso (incluidos archivados).
// Devuelve { results, createdCount, errorCount }: results es por fila en
// orden { excelRow, name, result: "Creado"|"Error", studentId, reason,
// value } (value solo en las creadas, para buildStudentDoc).
function planBulkCreate(canonicalRows, existingStudents, usedIds, classId) {
  const existing = bulkExistingSets(existingStudents);
  const seen = { curps: new Set(), names: new Set(), emails: new Set() };
  // Claves de correo de alumnos sin clase: valen para cualquier clase.
  const existingNoClassEmails = new Set();
  (existingStudents || []).forEach(st => {
    if (st && !st.classId && bulkTrim(st.email)) existingNoClassEmails.add(bulkTrim(st.email).toLowerCase());
  });
  const usedList = (usedIds || []).map(v => normalizeStudentIdServer(v)).filter(Boolean);
  const usedRows = usedList.map(id => ({ id: "used:" + id, studentId: id }));
  const results = [];
  let createdCount = 0, errorCount = 0;
  (canonicalRows || []).forEach(c => {
    const base = { excelRow: c.excelRow, name: c.name, result: "Error", studentId: "", reason: "", value: null };
    const v = validateBulkRow(c);
    if (!v.ok) { base.reason = v.error; errorCount++; results.push(base); return; }
    let dup = findBulkDuplicate(v.value, seen, existing, classId);
    if (!dup && v.value.email && existingNoClassEmails.has(v.value.email)) dup = "Ya existe un alumno con ese correo en este curso.";
    if (dup) { base.reason = dup; errorCount++; results.push(base); return; }
    // Primer libre (con la confirmación de resolveStudentIdAgainst: si
    // el primer libre estuviera tomado, devuelve el siguiente).
    const desired = firstFreeStudentId(usedList);
    const r = resolveStudentIdAgainst(usedRows, desired, null);
    const assigned = r.studentId;
    usedList.push(assigned);
    usedRows.push({ id: "bulk:" + assigned, studentId: assigned });
    seen.curps.add(v.value.curp);
    seen.names.add(bulkNameKey(v.value.name));
    if (v.value.email) seen.emails.add(v.value.email + "|" + classId);
    createdCount++;
    results.push({ ...base, result: "Creado", studentId: assigned, reason: "", value: v.value });
  });
  return { results, createdCount, errorCount };
}
// END-BULK-UPLOAD-HELPERS

exports.bulkCreateStudents = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const d = (data && typeof data === "object") ? data : {};
  const courseId = asTrimmedString(d.courseId);
  const teacherId = asTrimmedString(d.teacherId);
  const classId = asTrimmedString(d.classId);
  const force = d.force === true;
  if (!courseId || !teacherId || !classId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el curso, el maestro o la clase de la carga.");
  }
  const rawRows = Array.isArray(d.rows) ? d.rows : [];
  if (!rawRows.length) {
    throw new functions.https.HttpsError("invalid-argument", "La planilla no tiene alumnos.");
  }
  if (rawRows.length > BULK_MAX_ROWS) {
    throw new functions.https.HttpsError("invalid-argument", "La planilla tiene " + rawRows.length + " alumnos; el máximo por carga es " + BULK_MAX_ROWS + ".");
  }
  // Permiso: el mismo que el alta individual (admin, gestora, o maestro
  // solo en sus propios cursos). Se re-comprueba por fila con los mismos
  // datos de contexto, así que un lote no puede colar otro curso.
  const uid = context.auth.uid;
  const [adminSnap, managerSnap, teacherSnap] = await Promise.all([
    db.collection("admins").doc(uid).get(),
    db.collection("managers").doc(uid).get(),
    db.collection("teachers").doc(uid).get(),
  ]);
  const caller = {
    uid,
    isAdmin: adminSnap.exists,
    isManager: managerSnap.exists,
    teacherCourses: (teacherSnap.exists && Array.isArray(teacherSnap.data().courses)) ? teacherSnap.data().courses : [],
  };
  if (!canCreateStudent(caller, { courseId, teacherId })) {
    throw new functions.https.HttpsError("permission-denied", "No tienes permiso para dar de alta alumnos en este curso.");
  }
  // La clase debe existir y ser de este maestro y curso (igual que en
  // createStudent): si no, se rechaza el LOTE ENTERO antes de escribir nada.
  const classSnap = await db.collection("classes").doc(classId).get();
  if (!classSnap.exists) {
    throw new functions.https.HttpsError("invalid-argument", "La clase elegida no existe.");
  }
  const cl = classSnap.data() || {};
  if (cl.teacherId !== teacherId || cl.courseId !== courseId) {
    throw new functions.https.HttpsError("invalid-argument", "La clase elegida no es de este maestro y curso.");
  }
  const classInfo = {
    classId: classSnap.id,
    classLabel: classLabelForServer(cl.days, cl.startTime, cl.endTime),
    classMeetUrl: String(cl.meetUrl || "").trim(),
    classTimezone: classTimezoneOfServer(cl),
    classStartDate: /^\d{4}-\d{2}-\d{2}$/.test(String(cl.startDate || "").slice(0, 10)) ? String(cl.startDate).slice(0, 10) : "", // v42.51
  };
  // Semana heredada de la clase (no va en la planilla), igual que el alta
  // individual: la ficha nace con la semana actual de la clase.
  let currentWeek = null;
  if (d.currentWeek !== undefined && d.currentWeek !== null && d.currentWeek !== "") {
    const w = (typeof d.currentWeek === "string") ? parseInt(d.currentWeek, 10) : d.currentWeek;
    if (!Number.isInteger(w) || w < 0) {
      throw new functions.https.HttpsError("invalid-argument", "La semana actual no es válida.");
    }
    currentWeek = w;
  }
  // Normalización + huella ANTES de validar: el mismo archivo (mismo
  // contenido normalizado, mismo contexto) tiene la misma huella aunque
  // se suba con otro nombre.
  const canonicalRows = rawRows.map((r, i) => {
    const c = bulkCanonicalRow(r);
    if (!c.excelRow) c.excelRow = i + 2;
    return c;
  });
  const hash = bulkRowsHash(courseId, teacherId, classId, canonicalRows);
  const bulkRef = db.collection("bulkUploads").doc(hash);
  const fmtUploadDate = ms => {
    try { return new Date(ms).toLocaleDateString("es-MX", { day: "numeric", month: "long", year: "numeric" }); }
    catch (e) { return ""; }
  };
  if (!force) {
    const prev = await bulkRef.get();
    if (prev.exists) {
      const p = prev.data() || {};
      const ids = Array.isArray(p.studentIds) ? p.studentIds : [];
      throw new functions.https.HttpsError("already-exists",
        "Este archivo ya se cargó el " + (fmtUploadDate(p.createdAt) || "antes") + " por " + (p.createdByName || p.createdBy || "alguien") +
        "; se crearon " + (p.createdCount || 0) + " alumnos" + (ids.length ? " (" + ids[0] + " a " + ids[ids.length - 1] + ")" : "") + ".",
        { uploadedAt: p.createdAt || null, uploadedBy: p.createdByName || p.createdBy || "", createdCount: p.createdCount || 0, firstStudentId: ids[0] || "", lastStudentId: ids[ids.length - 1] || "" });
    }
  }
  // Duplicados: los alumnos existentes de ESTE curso se leen UNA sola
  // vez (incluidos los archivados: conservan ficha y GEC y cuentan).
  const existingSnap = await db.collection("students").where("courseId", "==", courseId).get();
  const existingStudents = [];
  existingSnap.forEach(snap => existingStudents.push({ id: snap.id, ...snap.data() }));
  // Segunda validación con el validador compartido del alta individual
  // (nombre, correo, generación, fecha): si una fila pasa la planilla
  // pero no el alta, esa fila falla con el motivo del validador.
  const sharedErrors = {};
  canonicalRows.forEach(c => {
    const chk = validateStudentCreateData({
      name: c.name, curp: c.curp, phone: c.phone, email: c.email,
      startDate: c.startDate, generation: c.generation,
      desiredStudentId: "GEC-0001", courseId, teacherId, classId,
      currentWeek, diplomas: {},
    });
    if (!chk.ok) sharedErrors[c.excelRow] = chk.error;
  });
  const createdByName = (teacherSnap.exists && teacherSnap.data().name) || uid;
  const result = await db.runTransaction(async (tx) => {
    // Anti re-subida también DENTRO de la transacción: dos subidas del
    // mismo archivo al mismo instante no crean el lote dos veces.
    if (!force) {
      const prevInTx = await tx.get(bulkRef);
      if (prevInTx.exists) {
        const p = prevInTx.data() || {};
        const ids = Array.isArray(p.studentIds) ? p.studentIds : [];
        throw new functions.https.HttpsError("already-exists",
          "Este archivo ya se cargó el " + (fmtUploadDate(p.createdAt) || "antes") + " por " + (p.createdByName || p.createdBy || "alguien") +
          "; se crearon " + (p.createdCount || 0) + " alumnos" + (ids.length ? " (" + ids[0] + " a " + ids[ids.length - 1] + ")" : "") + ".",
          { uploadedAt: p.createdAt || null, uploadedBy: p.createdByName || p.createdBy || "", createdCount: p.createdCount || 0, firstStudentId: ids[0] || "", lastStudentId: ids[ids.length - 1] || "" });
      }
    }
    const studentsSnap = await tx.get(db.collection("students"));
    const claimsSnap = await tx.get(db.collection("studentIdClaims"));
    const usedIds = [];
    studentsSnap.forEach(snap => { const s = snap.data() && snap.data().studentId; if (s) usedIds.push(String(s)); });
    claimsSnap.forEach(snap => usedIds.push(snap.id));
    const plan = planBulkCreate(canonicalRows, existingStudents, usedIds, classId);
    const createdIds = [];
    const results = plan.results.map(r => {
      // El validador compartido manda sobre el planificador: una fila
      // que pasó la planilla pero no el alta individual falla aquí y
      // no se escribe (el motivo del validador es el que se reporta).
      const reason = r.result === "Creado" ? (sharedErrors[r.excelRow] || "") : r.reason;
      if (r.result !== "Creado" || reason) {
        return { excelRow: r.excelRow, name: r.name, result: "Error", studentId: "", reason: reason || r.reason };
      }
      const v = { ...r.value, courseId, teacherId, classId, currentWeek, desiredStudentId: r.studentId };
      const ref = db.collection("students").doc();
      tx.set(ref, buildStudentDoc(v, r.studentId, classInfo));
      tx.set(db.collection("studentIdClaims").doc(r.studentId), { studentDocId: ref.id, createdAt: Date.now(), createdBy: uid, bulkUpload: hash });
      createdIds.push(r.studentId);
      return { excelRow: r.excelRow, name: r.name, result: "Creado", studentId: r.studentId, reason: "" };
    });
    tx.set(bulkRef, {
      hash, createdAt: Date.now(), createdBy: uid, createdByName,
      courseId, teacherId, classId, rowCount: canonicalRows.length,
      createdCount: createdIds.length, studentIds: createdIds,
    });
    return { results, createdCount: createdIds.length, errorCount: plan.results.length - createdIds.length };
  });
  return {
    ok: true, hash,
    createdCount: result.createdCount, errorCount: result.errorCount,
    results: result.results,
    firstStudentId: result.results.filter(r => r.result === "Creado").map(r => r.studentId)[0] || "",
    lastStudentId: result.results.filter(r => r.result === "Creado").map(r => r.studentId).slice(-1)[0] || "",
  };
});

// ===========================================================================
// Mejora 6: respaldo automático diario de Firestore (base de datos completa)
// ---------------------------------------------------------------------------
// Función programada nº 24 (1ª generación, mismo estilo que el resto del
// archivo: functions.runWith(...).pubsub.schedule(...).timeZone(...).onRun).
// NO es una callable: la invoca Pub/Sub con una cuenta gestionada por
// Google, así que NO necesita invocador allUsers y la política de
// organización que bloquea allUsers NO hay que quitarla para esta mejora.
//
// Qué hace, una vez al día a las 03:00 America/Mexico_City:
//   1. Lanza una exportación administrada de la base (default) COMPLETA
//      con la API de administración de Firestore
//      (projects.databases.exportDocuments, vía googleapis, ya presente
//      como dependencia). NO se pasa lista de colecciones: la exportación
//      administrada incluye todas las colecciones raíz y subcolecciones,
//      incluidas las que se creen en el futuro.
//   2. Espera a que termine la operación (la base es pequeña; el límite
//      de espera es 420 s, dentro del timeout de 540 s de la función).
//   3. Escribe el resultado en backupRuns/{YYYY-MM-DD} con el Admin SDK:
//      fecha, hora, estado ("ok" o "error"), ruta, operación y mensaje
//      de error. Si la exportación falla, también escribe el documento
//      con estado "error" y luego relanza el error para que la ejecución
//      quede marcada como fallida en los registros.
// Destino: bucket DEDICADO gs://portal-maestros-gecatech-backups (NO el
// bucket por defecto). Ruta: firestore/YYYY-MM-DD/HHmm/ — ahí queda el
// archivo *.overall_export_metadata, que es el que se usa para restaurar.
// Retención de 30 días: NO va en código; es una regla de ciclo de vida
// de borrado del bucket (paso de despliegue, ver checklist).
//
// ALCANCE: este respaldo cubre SOLO Firestore. NO incluye las cuentas de
// Firebase Auth ni los archivos de Cloud Storage. Los PDF de
// alumnos/... ya tienen copia en Drive por maestro (backupDocToDrive);
// los de diplomados/... y teacher-photos/... no tienen copia.
// firestore.rules NO se toca: la función usa el Admin SDK. Si algún día
// el portal llega a mostrar backupRuns, ahí se añadiría lectura solo
// para admin/gestora; no ahora.
// ===========================================================================

const DAILY_BACKUP_BUCKET = "portal-maestros-gecatech-backups";
const DAILY_BACKUP_SCHEDULE = "0 3 * * *";
const DAILY_BACKUP_TIME_ZONE = "America/Mexico_City";
const DAILY_BACKUP_TIMEOUT_SECONDS = 540;
const DAILY_BACKUP_MEMORY = "256MB";
const DAILY_BACKUP_MAX_INSTANCES = 1;
// Límite de espera a que termine la operación de exportación (ms).
// 420 s deja margen dentro del timeout de 540 s de la función.
const DAILY_BACKUP_WAIT_MS = 420000;
const DAILY_BACKUP_POLL_MS = 10000;

// Fecha y hora en America/Mexico_City, sin depender del TZ del runtime.
// Devuelve { date: "YYYY-MM-DD", time: "HHmm", hour: "HH", minute: "mm" }.
function dailyBackupDateParts(now) {
  const d = now instanceof Date ? now : new Date(now);
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: DAILY_BACKUP_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = {};
  for (const p of fmt.formatToParts(d)) parts[p.type] = p.value;
  return {
    date: parts.year + "-" + parts.month + "-" + parts.day,
    time: parts.hour + parts.minute,
    hour: parts.hour,
    minute: parts.minute,
  };
}

// Prefijo de destino de la exportación, con barra final (la exportación
// administrada crea ahí sus archivos, incluido *.overall_export_metadata).
function dailyBackupOutputPrefix(bucket, now) {
  const p = dailyBackupDateParts(now);
  return "gs://" + bucket + "/firestore/" + p.date + "/" + p.time + "/";
}

// Documento de estado que se guarda en backupRuns/{YYYY-MM-DD}.
// estado: "ok" | "error". error: mensaje de error ("" cuando todo va bien).
function dailyBackupStatusDoc(parts, status, outputPrefix, operationName, errorMessage) {
  return {
    fecha: parts.date,
    hora: parts.hour + ":" + parts.minute,
    estado: status,
    ruta: outputPrefix || "",
    operacion: operationName || "",
    error: errorMessage || "",
  };
}

// Espera a que termine una operación de exportación de Firestore.
// Devuelve { done: true } si terminó bien, o { done, error } en otro caso.
async function waitForFirestoreExportOperation(firestoreAdmin, operationName, waitMs) {
  if (!operationName) {
    return { done: false, error: "la API no devolvió el nombre de la operación de exportación" };
  }
  const deadline = Date.now() + waitMs;
  for (;;) {
    const res = await firestoreAdmin.projects.databases.operations.get({ name: operationName });
    const op = (res && res.data) || {};
    if (op.done) {
      if (op.error) {
        return { done: true, error: (op.error && op.error.message) || JSON.stringify(op.error) };
      }
      return { done: true };
    }
    if (Date.now() >= deadline) {
      return { done: false, error: "la exportación no terminó antes del límite de espera; la operación " + operationName + " sigue en curso" };
    }
    await new Promise((r) => setTimeout(r, DAILY_BACKUP_POLL_MS));
  }
}

// Lógica del respaldo diario. `now` es opcional (solo para pruebas).
async function runDailyFirestoreBackup(now) {
  const at = now ? new Date(now) : new Date();
  const parts = dailyBackupDateParts(at);
  const outputPrefix = dailyBackupOutputPrefix(DAILY_BACKUP_BUCKET, at);
  const docRef = db.collection("backupRuns").doc(parts.date);
  let operationName = "";
  try {
    const projectId =
      process.env.GCLOUD_PROJECT ||
      process.env.GCP_PROJECT ||
      (admin.app().options && admin.app().options.projectId) ||
      "portal-maestros-gecatech";
    // Credenciales por defecto del entorno (cuenta de servicio de las
    // funciones). Necesita roles/datastore.importExportAdmin sobre el
    // proyecto (paso de despliegue).
    const auth = await google.auth.getClient({
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    });
    const firestoreAdmin = google.firestore({ version: "v1", auth });
    const res = await firestoreAdmin.projects.databases.exportDocuments({
      name: "projects/" + projectId + "/databases/(default)",
      // Sin collectionIds: exportación COMPLETA (todas las colecciones
      // raíz y subcolecciones, incluidas las futuras).
      requestBody: { outputUriPrefix: outputPrefix },
    });
    const operation = (res && res.data) || {};
    operationName = operation.name || "";
    let waited = { done: !!operation.done };
    if (operation.done && operation.error) {
      waited = { done: true, error: (operation.error && operation.error.message) || JSON.stringify(operation.error) };
    } else if (!operation.done) {
      waited = await waitForFirestoreExportOperation(firestoreAdmin, operationName, DAILY_BACKUP_WAIT_MS);
    }
    if (waited.error) throw new Error(waited.error);
    if (!waited.done) throw new Error("la exportación no terminó antes del límite de espera; la operación " + operationName + " sigue en curso");
    await docRef.set(Object.assign(
      dailyBackupStatusDoc(parts, "ok", outputPrefix, operationName, ""),
      { creadoEn: admin.firestore.FieldValue.serverTimestamp() }
    ));
    console.log("[respaldo-diario] ok " + parts.date + " " + parts.hour + ":" + parts.minute + " ruta=" + outputPrefix + " operacion=" + operationName);
    return { ok: true, date: parts.date, outputPrefix, operation: operationName };
  } catch (e) {
    const message = (e && e.message) ? e.message : String(e);
    console.error("[respaldo-diario] ERROR " + parts.date + " " + parts.hour + ":" + parts.minute + " ruta=" + outputPrefix + " " + message);
    try {
      await docRef.set(Object.assign(
        dailyBackupStatusDoc(parts, "error", outputPrefix, operationName, message),
        { creadoEn: admin.firestore.FieldValue.serverTimestamp() }
      ));
    } catch (writeErr) {
      console.error("[respaldo-diario] ERROR no se pudo escribir backupRuns/" + parts.date + ": " + ((writeErr && writeErr.message) || writeErr));
    }
    throw e;
  }
}

// ---------- Asistente del portal (fase 2: CONTESTA Y HACE, v42.8;
// mejoras v42.19: datos en vivo, avisos generales, memoria y voz) ----------
// Chat "Pregúntame del portal" (30 nov 2026, v42.6; fase 2 el 1 dic
// 2026, v42.8): responde preguntas acerca del portal con la guía y los
// datos duros de la escuela, y además HACE cosas con herramientas
// (acciones): lista deudores, borrador de aviso (siempre con
// confirmación antes de publicar), su propia deuda y conteos de
// alumnos. NUNCA mueve dinero, NUNCA borra nada y NUNCA ve datos de
// otra persona que no le tocan: cada acción lee solo dentro del alcance
// de quien pregunta (ver getAssistantScope) y todo lo que escribe
// (publicar un aviso) exige una confirmación explícita del usuario en
// la callable assistantConfirmAction. El borrador se guarda en
// assistantDrafts/{id} (solo-servidor, sin reglas de lectura) y caduca
// a las 24 horas.
// v42.19 (3 dic 2026): 7 acciones en total. Nuevas: course_week (qué
// tema toca esta semana o una semana dada, con la semana real del
// curso y su temario), next_class (cuándo es la próxima clase, en la
// zona horaria de la clase) y list_current (quiénes van al corriente).
// draft_notice ahora también prepara avisos GENERALES para todo un
// curso con lo que dicta el maestro (kind "general"), además de los
// de deudores (kind "debtors"); ambos son borrador + confirmación.
// suggestQuestionAnswer redacta el borrador de respuesta a una
// pregunta de alumno (el maestro la revisa y la publica él mismo con
// el botón Responder; el asistente NUNCA publica respuestas solo).
// Memoria (v42.19): el cliente manda las últimas 6 preguntas y
// respuestas de la charla; el servidor las pone en el prompt para
// entender referencias ("¿y de la semana 10?"). La voz (micrófono,
// Web Speech API) vive solo en el cliente; aquí no cambia nada.
// ABIERTO PARA TODOS (1 dic 2026, v42.12): la tarjeta se muestra en
// Inicio en ambos portales y la callable acepta a cualquier usuario
// con sesión (administrador, gestora, maestra o alumno). Las acciones
// se construyen con permisos por rol (admin, gestora, maestra, alumno):
// el alumno solo ve su propia deuda y la maestra solo sus cursos.
// Antes (v42.6b–v42.11) solo el administrador lo veía y la callable
// rechazaba a quien no estuviera en admins/{uid}.
// TOPE TOTAL de 80 unidades por día entre todos (v42.7): con Groq
// gratis (200,000 tokens/día). Una pregunta normal cuesta 1 unidad;
// una ACCIÓN cuesta 2 (usa ~el doble de tokens: clasificar + hacer).
// El límite de 30/día por usuario queda como respaldo (también en
// unidades). Modelo: openai/gpt-oss-120b en Groq, con la llave gratis
// del usuario (la misma de Picolini Studio) en el secreto GROQ_API_KEY
// de Firebase — nunca escrita en este archivo. Publicación: guardar la
// llave con `firebase functions:secrets:set GROQ_API_KEY` en Cloud
// Shell ANTES de desplegar (copiándola de los ajustes de Picolini
// Studio); sin el secreto el chat responde con error. Si Groq responde
// 429 (límite por minuto: 8,000 tokens/min ≈ 3 preguntas/min), NO se
// consume el cupo del día y se le dice que intente de nuevo en un
// momento (se devuelve lo reservado, ver refundAssistantQuota).

const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = "openai/gpt-oss-120b";
const ASSISTANT_DAILY_LIMIT = 30;
const ASSISTANT_GLOBAL_DAILY_LIMIT = 80;
const ASSISTANT_MAX_QUESTION_CHARS = 500;
// Una acción cuesta 2 unidades del tope (una pregunta normal, 1): la
// acción usa ~el doble de tokens (clasificar + hacer + redactar).
const ASSISTANT_ACTION_COST = 2;
// Acciones que el asistente puede hacer (fase 2 + v42.19). Solo
// estas: cualquier otra cosa que le pidan HACER se remite a su
// pantalla del portal.
const ASSISTANT_ACTIONS = ["list_debtors", "draft_notice", "my_debt", "count_students", "course_week", "next_class", "list_current", "subject_grades"];
// Máximo de intercambios de la charla que el cliente manda como
// memoria (v42.19): las últimas 6 preguntas con sus respuestas.
const ASSISTANT_HISTORY_MAX = 6;

// Conocimiento del asistente: resumen fiel de la guía del portal y
// los datos duros de la escuela. Si algo no está aquí, el modelo debe
// decir que no lo sabe (ver buildAssistantPrompt).
const PORTAL_KNOWLEDGE = [
"CUENTAS Y SESIÓN",
"- Nadie se registra solo: la cuenta la crea el administrador (Profe Anghelo) con el correo y da una contraseña temporal. Al entrar la primera vez, el portal pide cambiarla por una propia. El administrador nunca ve las contraseñas. Si se te olvida la contraseña, pídele al administrador que te ponga una temporal y cámbiala al entrar.",
"- Portal de maestros: gecatechmx.com/maestros. Portal de alumnos: gecatechmx.com/alumnos.",
"- Sesión del maestro: se cierra sola a los 30 minutos sin usar el portal; a los 25 minutos avisa con '¿Sigues ahí?' y hay que pulsar 'Seguir trabajando'. La sesión del alumno no se cierra.",
"- Si al guardar sale 'Missing or insufficient permissions', la sesión se venció: cierra sesión, vuelve a entrar y guarda luego luego.",
"- Roles: solo Anghelo es administrador. Miss Denny Román es la única gestora: crea cuentas y publica avisos, ve a todos los alumnos y todas las clases; no puede hacer administrador a nadie ni cambiar los datos de los maestros. Cada maestro ve solo a sus alumnos; el alumno solo ve lo suyo.",
"",
"CURSOS Y PRECIOS",
"- 6 cursos: Auxiliar en Ingeniería Industrial, Auxiliar Administrativo, Auxiliar en Recursos Humanos, Asistente Educativo, Psicología Educativa y Educación Especial.",
"- Inscripción: $150. Cada clase: $90 en 2026 y $100 desde enero de 2027.",
"- Clases: 1 vez por semana, 2 horas, por Google Meet, y quedan grabadas.",
"- Documentos de inscripción: INE, CURP, acta de nacimiento, comprobante de domicilio y comprobante de estudios (mínimo secundaria).",
"",
"PARA EL MAESTRO",
"- Primero registra tu clase en Mis clases (curso, días, horario y zona horaria); sin clase registrada no puedes dar de alta alumnos. Puedes registrar más de una clase.",
"- Enlace de Meet: en la tarjeta de tu clase, en Mis alumnos, pulsa 'Generar enlace fijo': el portal crea el enlace en TU calendario de Google y lo guarda en la clase. Es el mismo enlace siempre. También puedes pegar tu propio enlace y pulsar 'Guardar enlace'. En Mis clases puedes eliminar el evento de Meet.",
"- Conecta tus cuentas de Google en Mi cuenta: Classroom (ver clases, tareas y calificar), Drive (los documentos de tus alumnos se guardan también en tu Drive, carpeta 'Gecatech – Respaldo') y Calendario (para generar los enlaces de Meet). Si una conexión no se guarda a la primera, desconecta y vuelve a conectar.",
"- Dar de alta a un alumno en Mis alumnos: nombre, CURP, teléfono, fecha de inicio de clases, generación (año de graduación) y clase. Cada inscripción recibe un código único (por ejemplo GEC-0010) que nunca se reutiliza; si un alumno cursa dos cursos, tiene dos códigos y entra con una sola cuenta. También se pueden cargar muchos alumnos a la vez con Excel: en Mis alumnos, 'Descargar plantilla de carga', llenarla y 'Cargar alumnos en Excel'.",
"- Documentos del alumno: en la columna Docs se suben INE, CURP, acta, comprobante de domicilio y comprobante de estudios; hay que elegir qué documento es al subir, y arriba se ve una lista con los que ya están y los que faltan (de 5). Solo los ven el maestro y el administrador. Cada documento tiene botón Ver para verlo en el portal.",
"- Acceso del alumno: en la columna Acceso, 'Crear cuenta' (con su correo y una contraseña) o 'Vincular cuenta existente' (si ya tiene cuenta). 'Quitar acceso' le quita la entrada sin borrar su ficha. Solo el administrador puede archivar a un alumno (desaparece de la lista y se puede restaurar; no se borra nada).",
"- Mi cuenta: tu foto (la ven tus alumnos), tu WhatsApp (botón para que te escriban) y 'Mis datos para recibir pagos' (banco, titular, tarjeta y CLABE; tus alumnos los copian desde su portal para pagarte por transferencia).",
"- En Inicio ves 'Preguntas sin responder' (las preguntas de tus alumnos, se responden en Mis alumnos) y 'Comprobantes por revisar' (confirmar o rechazar con motivo; si lo rechazas, el alumno puede volver a subirlo). Cuando un alumno sube su comprobante, el portal lo revisa solo con Vision y te marca si el monto y la fecha de la foto cuadran con lo que escribió ('Coincide', 'No coincide' o 'Revisar a mano'); tú sigues confirmando solo con tu estado de cuenta. Con «Solo dudosos» ves solo los que no coinciden, no se leen o aún no tienen marca, y los que coinciden se pueden confirmar en lote con confirmación en dos pasos (nunca se confirma nada solo). Vision también marca los comprobantes de diplomado. Si una alumna sale no vinculada con Classroom en Calificación de la materia, vincúlala a mano con «Vincular con Classroom» en su fila.",
"- Pago manual: si un alumno te paga sin comprobante, regístralo tú desde su ficha, en Pagos: eliges las semanas, el método y la fecha (no puede ser futura); el monto se pone solo. También se puede pagar hasta 4 semanas por adelantado.",
"- Semana actual: se calcula sola por fecha en la zona horaria de la clase (semana 1 en la fecha de inicio, +1 cada 7 días). El maestro solo la corrige con el selector de materia o el botón 'Volver a automática' si una clase se recorrió.",
"- Avisos: en Avisos o en Mis alumnos, 'Publicar aviso' con título y mensaje; se puede avisar a varios cursos a la vez o a 'Todos los cursos'. Los avisos de menos de 7 días llevan la etiqueta 'Nuevo'. Para borrar un aviso de varios cursos, el portal pregunta si solo ese curso o en todos.",
"- Classroom: ver clases y tareas, crear tareas (Publicar, Programar o Guardar borrador), ver entregas con sus archivos, calificar y devolver, exportar entregas en Excel. Al crear puedes elegir Tarea, Tarea con cuestionario, Pregunta, Material, Reutilizar publicación o Tema. Para Material y Tema hay que desconectar y volver a conectar Classroom una vez.",
"- Cursos: ver temario y grabaciones. Las grabaciones las ven los alumnos solo desde la fecha en que entraron. En Mis clases, 'Ver material' muestra los materiales de Classroom por tema.",
"- Calificación de la materia: en la página de tu clase (botón dorado 'Ver material y Classroom'), sección 'Calificación de la materia', calificas cada materia de 0 a 10 con un decimal. El portal sugiere el promedio de las tareas calificadas; aceptas, escribes a mano o modificas. 'Guardar borrador' no lo ve el alumno; 'Publicar calificaciones' ya lo ve en su portal. Después puedes corregir u ocultar. En la lista solo aparecen los alumnos que sí cursaron esa materia: quien entró después la tomará al final del curso. La gestora solo ve las calificaciones, sin editar.",
"- Exportar lista en Excel: descarga la lista de asistencia del mes, igual a la plantilla de la escuela, con el logo; también se puede descargar la plantilla en blanco. Al exportar, el portal pregunta el nombre del archivo.",
"- Notificaciones en vivo: cuando llega un comprobante, una pregunta o un aviso nuevo, aparece una ventanita abajo a la derecha con un sonido suave; el sonido se prende o se apaga en Mi cuenta.",
"",
"PARA EL ALUMNO",
"- Entras a gecatechmx.com/alumnos con tu correo y contraseña. Ves tus cursos con tu maestro, su foto y su botón de WhatsApp, el botón dorado 'Entrar a mi clase' (Meet) y 'Entrar a mi Classroom'.",
"- 'Vas en la semana N': ves tu semana actual y las pasadas desde la fecha en que entraste; nunca ves las semanas futuras, ni el temario completo, ni cuántas semanas dura tu curso en total.",
"- Calificación de la materia: cuando tu maestro publica la calificación de una materia (de 0 a 10), la ves en Material y tareas y en la tarjeta 'Mis calificaciones', con las materias que ya terminaste y la que vas cursando. Solo ves tus calificaciones publicadas, nunca las de otros alumnos.",
"- Material: en tu curso pulsa 'Ver material de clase': está el material desde la materia en la que entraste, hacia adelante, hasta tu semana actual. La hora de clase se muestra convertida a tu zona horaria, junto al horario de tu maestro.",
"- Mis pagos: eliges las semanas que pagas, el portal calcula el total ($90 por semana en 2026, $100 desde enero de 2027) y subes la foto de tu comprobante (monto y fecha de la transferencia). Ves si tu pago está pendiente, confirmado o rechazado. Arriba ves si te faltan semanas, si vas al corriente o si vas adelantado; puedes pagar hasta 4 semanas por adelantado. Un comprobante rechazado se puede volver a enviar; si se envía 3 veces en el mismo día, queda bloqueado hasta el día siguiente. Junto a Mis pagos, en 'Datos para pagar', copias los datos bancarios de tu maestro.",
"- Preguntar a mi maestro: escribe tu duda y tu maestro te responde ahí mismo.",
"- Mis tareas: ves tus tareas de Classroom, si ya las entregaste y tu calificación; se vinculan por tu correo aunque tu nombre en Classroom sea distinto.",
"- Documentos: subes tus documentos de inscripción eligiendo qué documento es (INE, CURP, acta, comprobante de domicilio, comprobante de estudios) y ves cuáles te faltan.",
"- Cambiar contraseña: en Mi cuenta, arriba a la derecha.",
"- El día de tu clase te aparece una banda dorada 'Hoy tienes clase de...'.",
"- ¿Dudas o ayuda? Escríbele al administrador, Profe Anghelo, por WhatsApp al 639 174 38 91.",
].join("\n");

// Bloque QUIEN PREGUNTA del prompt (v42.20): le dice al modelo quién
// pregunta y cuáles son SUS cursos, para que "me", "mis cursos" y "mi
// próxima clase" no se resuelvan como todos los cursos del portal.
// `who` es {role, displayName, ownCourseNames, ownClassLabels?}.
// (v42.21) ownClassLabels: las clases propias con su día, para
// distinguirlas de las del mismo curso de otro maestro. Función pura.
function buildAssistantWhoBlock(who) {
  if (!who || typeof who !== "object") return "";
  const names = Array.isArray(who.ownCourseNames) ? who.ownCourseNames.filter(Boolean) : [];
  const classes = Array.isArray(who.ownClassLabels) ? who.ownClassLabels.filter(Boolean) : [];
  const name = typeof who.displayName === "string" ? who.displayName.trim() : "";
  const mine = "{\"course\":\"mis cursos\"}";
  if (who.role === "admin") {
    return "QUIEN PREGUNTA: el administrador" + (name ? " " + name : "") + (names.length ? ". Como maestro imparte: " + names.join(", ") + "." : ". No tiene cursos registrados como maestro.")
      + (classes.length ? " Sus clases: " + classes.join("; ") + "." : "")
      + " Cuando diga \"me\", \"mis cursos\", \"mi próxima clase\" o \"quién me debe\" sin nombrar un curso, usa " + mine + "."
      + " Solo cuando diga \"todos\", \"en total\" o nombre otro curso, usa todos los cursos o ese curso.\n";
  }
  if (who.role === "teacher") {
    return "QUIEN PREGUNTA: la maestra" + (name ? " " + name : "") + (names.length ? ". Imparte: " + names.join(", ") + "." : ".")
      + (classes.length ? " Sus clases: " + classes.join("; ") + "." : "")
      + " Cuando diga \"mis cursos\" o \"mi próxima clase\" sin nombrar un curso, usa " + mine + ".\n";
  }
  if (who.role === "student") {
    return "QUIEN PREGUNTA: un alumno" + (name ? " (" + name + ")" : "") + (names.length ? ". Sus cursos: " + names.join(", ") + "." : ".")
      + " Cuando diga \"mis cursos\" sin nombrar un curso, usa " + mine + ".\n";
  }
  if (who.role === "manager") {
    return "QUIEN PREGUNTA: la gestora" + (name ? " " + name : "") + ". Puede ver todos los cursos; para ella \"mis cursos\" son todos los cursos.\n";
  }
  return "QUIEN PREGUNTA: alguien sin cursos vinculados en el portal.\n";
}

// A quién remite el "No lo sé" según quién pregunta (v42.20): al
// administrador NO se le dice que le pregunte al administrador (es él
// mismo). Función pura.
function assistantFallbackReferral(who) {
  if (who && who.role === "admin") return "si la pregunta no se puede responder con ella, di \"No lo sé con la información del portal\" y di que lo revise en el portal (es el administrador).";
  if (who && (who.role === "teacher" || who.role === "manager")) return "si la pregunta no se puede responder con ella, di \"No lo sé con la información del portal\" y di que le pregunte al administrador Profe Anghelo por WhatsApp al 639 174 38 91.";
  return "si la pregunta no se puede responder con ella, di \"No lo sé con la información del portal\" y di a quién preguntarle: su maestro, o el administrador Profe Anghelo por WhatsApp al 639 174 38 91.";
}

// Prompt completo del asistente: instrucciones + guía + pregunta.
// Función pura (sin Firestore ni red) para poder probarla en Node.
// Fase 2 (v42.8): además de contestar, el modelo puede pedir una de
// las acciones devolviendo SOLO el JSON de la acción; el servidor la
// ejecuta con los permisos de quien pregunta y nunca sin confirmación
// cuando escribe (ver runAssistantAction). `courses` es la lista de
// cursos del portal (id + nombre) para que el modelo no invente
// nombres; si no se pasa, el protocolo de acciones va igual.
// v42.19: `history` son las últimas preguntas y respuestas de la
// charla (ya limpias por sanitizeAssistantHistory): van en el prompt
// para que el modelo entienda referencias ("¿y de la semana 10?").
// Las 7 acciones son: list_debtors, draft_notice (deudores o general),
// my_debt, count_students, course_week, next_class y list_current.
// v42.20: `who` es {role, displayName, ownCourseNames} (opcional, para
// no romper las pruebas viejas): va en el bloque QUIEN PREGUNTA y en
// la remisión del "No lo sé" según el rol.
// v42.21: `who` también puede traer ownClassLabels (opcional): las
// clases propias con su día ("Auxiliar Administrativo — miércoles"),
// para distinguirlas de las del mismo curso de otro maestro.
function buildAssistantPrompt(question, courses, history, who) {
  const courseList = (Array.isArray(courses) ? courses : [])
    .map(c => "- " + (c && c.name ? c.name : "")).filter(Boolean).join("\n") || "- (sin lista de cursos cargada)";
  const historyLines = (Array.isArray(history) ? history : [])
    .map(h => "P: " + (h.q || "") + "\nR: " + (h.a || ""))
    .filter(Boolean).join("\n");
  return "Eres el asistente del Portal Gecatech. Respondes en español, corto y claro (máximo unas 120 palabras, salvo que te pidan pasos detallados).\n"
    + buildAssistantWhoBlock(who)
    + "REGLAS (obligatorias):\n"
    + "1. Usa SOLO la información de la guía de abajo y los datos que te da el servidor en las acciones. " + assistantFallbackReferral(who) + "\n"
    + "2. Nunca inventes pasos, precios, horarios, enlaces, nombres ni fechas.\n"
    + "3. Nunca des datos de otra persona: ni fichas, ni CURP, ni pagos, ni datos bancarios. Cuando listes deudores, alumnos al corriente, temas de la semana o próximas clases, usa solo los datos que te da el servidor en la acción, nunca inventes nombres.\n"
    + "4. ACCIONES (fase 2 + v42.19 + v42.52): además de contestar, puedes HACER estas 8 cosas, y solo estas. Si el usuario pide una, responde SOLO con el JSON de la acción, sin texto extra:\n"
    + "   - Ver quiénes deben: {\"action\":\"list_debtors\"} o {\"action\":\"list_debtors\",\"course\":\"Nombre del curso\"} o {\"action\":\"list_debtors\",\"week\":9}\n"
    + "   - Ver quiénes van al corriente (sin semanas por pagar hasta hoy): {\"action\":\"list_current\"} o {\"action\":\"list_current\",\"course\":\"Nombre del curso\"}\n"
    + "   - Qué tema toca esta semana (o una semana dada) en un curso: {\"action\":\"course_week\"} o {\"action\":\"course_week\",\"course\":\"Nombre del curso\"} o {\"action\":\"course_week\",\"week\":10} (se pueden combinar curso y semana)\n"
    + "   - Cuándo es la próxima clase: {\"action\":\"next_class\"} o {\"action\":\"next_class\",\"course\":\"Nombre del curso\"}\n"
    + "   Ejemplos (v42.20): «¿Cuál es mi próxima clase?» o «¿Cuándo es mi siguiente clase?» → {\"action\":\"next_class\",\"course\":\"mis cursos\"}; «¿Quién me debe?» → {\"action\":\"list_debtors\",\"course\":\"mis cursos\"}; «¿Quiénes deben en total?» → {\"action\":\"list_debtors\"} (sin curso = todos los cursos del alcance); «¿Qué tema toca esta semana?» → {\"action\":\"course_week\",\"course\":\"mis cursos\"}; «¿Quiénes van al corriente?» → {\"action\":\"list_current\",\"course\":\"mis cursos\"}. \"mis cursos\" son los cursos propios de quien pregunta (los que imparte como maestro, o sus inscripciones si es alumno).\n"
    + "   - Preparar un aviso para los que deben: {\"action\":\"draft_notice\",\"courses\":[\"Nombre del curso\"]} o {\"action\":\"draft_notice\",\"courses\":[\"all\"]} (si el usuario dicta algo del mensaje, añade \"note\":\"lo que dictó\"). El aviso NUNCA se publica solo: el servidor lo guarda como borrador y el usuario lo confirma con un toque.\n"
    + "   - Preparar un aviso general para todo un curso (no solo deudores): {\"action\":\"draft_notice\",\"kind\":\"general\",\"courses\":[\"Nombre del curso\"]} o {\"action\":\"draft_notice\",\"kind\":\"general\",\"courses\":[\"all\"]} con \"note\":\"lo que dictó el maestro\" (obligatorio: sin mensaje dictado no hay aviso que preparar). También va como borrador con confirmación.\n"
    + "   - Ver cuánto debe el propio alumno: {\"action\":\"my_debt\"}\n"
    + "   - Contar alumnos de un curso: {\"action\":\"count_students\"} o {\"action\":\"count_students\",\"course\":\"Nombre del curso\"}\n"
    + "   - Ver calificaciones de la materia (0 a 10): {\"action\":\"subject_grades\"} o {\"action\":\"subject_grades\",\"course\":\"Nombre del curso\"}. El alumno solo recibe las suyas publicadas; la maestra, las de sus grupos.\n"
    + "   Nunca inventes nombres de cursos: usa solo los de la lista de abajo. Si el curso que pide no está en la lista, contesta con texto normal diciendo que no existe ese curso.\n"
    + "5. NUNCA muevas dinero, NUNCA borres nada y NUNCA publiques un aviso sin confirmación. Si te piden HACER algo que no es una de las 8 acciones (marcar un pago, dar de alta a alguien, cambiar datos, borrar algo, o contestar una pregunta de un alumno), explica que no puedes hacerlo desde el chat y señala en qué pantalla del portal se hace. Para contestar una pregunta de un alumno, la maestra usa el botón \"Sugerir respuesta\" en Mis alumnos, en Preguntas de alumnos: el asistente solo redacta el borrador y ella lo revisa y lo publica.\n"
    + "6. Si la pregunta es de un alumno sobre su curso, responde como para un alumno; si es de un maestro, como para un maestro.\n"
    + "7. CONVERSACIÓN ANTERIOR: abajo va lo que ya se preguntó y respondió en esta charla. Úsalo solo para entender referencias como \"¿y de la semana 10?\" o \"¿y en el otro curso?\". No repitas la conversación en tu respuesta.\n\n"
    + "CURSOS DEL PORTAL:\n" + courseList + "\n\n"
    + "CONVERSACIÓN ANTERIOR:\n" + (historyLines || "(sin conversación anterior)") + "\n\n"
    + "GUÍA DEL PORTAL:\n" + PORTAL_KNOWLEDGE + "\n\n"
    + "PREGUNTA: " + question + "\n\nRESPUESTA:";
}

// Extrae la acción del texto del modelo: solo vale si el texto es (o
// contiene al inicio) un JSON con "action" en ASSISTANT_ACTIONS. Todo
// lo demás se trata como respuesta normal. Función pura.
function extractAssistantAction(text) {
  const t = String(text || "").trim();
  if (!t) return null;
  const start = t.indexOf("{");
  if (start < 0) return null;
  const end = t.lastIndexOf("}");
  if (end <= start) return null;
  let parsed = null;
  try { parsed = JSON.parse(t.slice(start, end + 1)); } catch (e) { return null; }
  if (!parsed || typeof parsed !== "object") return null;
  if (!ASSISTANT_ACTIONS.includes(parsed.action)) return null;
  return parsed;
}

// Red de seguridad (v42.20): si el modelo contestó "No lo sé" pero la
// pregunta pide claramente una de las acciones, se detecta la intención
// aquí y el servidor ejecuta la acción en vez de devolver el "No lo
// sé". Devuelve {action, params} o null. Función pura (sin Firestore).
// `courses` es la lista de cursos para resolver un curso nombrado en la
// pregunta; sin ella, los cursos nombrados no se resuelven y se usa
// "mis cursos".
function detectAssistantIntent(question, courses) {
  const q = " " + normPersonName(question || "") + " ";
  if (!q.trim()) return null;
  const has = (...words) => words.some(w => q.includes(w));
  const namedCourse = () => {
    for (const c of (courses || [])) {
      const n = normPersonName(c.name || "");
      if (n && q.includes(n)) return c.name;
    }
    return null;
  };
  // "Cuánto debo yo" es del alumno: va antes que "quién debe", y
  // "voy al corriente" también es del alumno, no la lista general.
  if (has("cuanto debo", "mi deuda", "que debo yo", "cuanto es mi deuda")) return { action: "my_debt", params: {} };
  if (has("voy al corriente", "estoy al corriente", "ando al corriente")) return { action: "my_debt", params: {} };
  if (has("proxima clase", "siguiente clase", "cuando es mi clase", "cuando tengo clase", "mi proxima clase")) {
    const named = namedCourse();
    return { action: "next_class", params: named ? { course: named } : { course: "mis cursos" } };
  }
  if (has("que tema toca", "tema de esta semana", "tema toca esta semana", "que tema hay esta semana", "tema de la semana")) {
    const named = namedCourse();
    return { action: "course_week", params: named ? { course: named } : { course: "mis cursos" } };
  }
  if (has("van al corriente", "quienes van al corriente", "quien va al corriente", "al corriente")) {
    const named = namedCourse();
    return { action: "list_current", params: named ? { course: named } : { course: "mis cursos" } };
  }
  if (has("quien me debe", "quienes me deben", "me debe", "me deben", "mis deudores")) {
    const named = namedCourse();
    return { action: "list_debtors", params: named ? { course: named } : { course: "mis cursos" } };
  }
  if (has("quienes deben", "quien debe", "deudores", "quien falta por pagar", "quienes deben en total")) {
    const named = namedCourse();
    return { action: "list_debtors", params: named ? { course: named } : {} };
  }
  if (has("calificacion", "calificaciones", "mi nota", "mis notas", "que saque", "cuanto saque", "nota de la materia")) {
    const named = namedCourse();
    return { action: "subject_grades", params: named ? { course: named } : { course: "mis cursos" } };
  }
  if (has("cuantos alumnos hay", "cuantos alumnos tiene", "cuantos alumnos son")) {
    const named = namedCourse();
    return { action: "count_students", params: named ? { course: named } : {} };
  }
  return null;
}

// Prompt para redactar el borrador de un aviso a los deudores (fase 2):
// el modelo recibe solo cuántos deben y en qué cursos (nunca nombres
// ni montos de otros) y devuelve SOLO el JSON {title, text}. Función pura.
function buildNoticeDraftPrompt(o) {
  const courses = (o && Array.isArray(o.courseNames) ? o.courseNames : []).filter(Boolean);
  const n = (o && typeof o.debtorCount === "number") ? o.debtorCount : 0;
  const note = (o && typeof o.note === "string" ? o.note.trim() : "");
  return "Redacta un aviso corto y amable para los alumnos que deben colegiatura en "
    + (courses.length ? courses.join(", ") : "sus cursos")
    + " (" + n + (n === 1 ? " alumno debe" : " alumnos deben") + ").\n"
    + "REGLAS: título de máximo 80 caracteres; mensaje de máximo 400 caracteres; tono amable y claro; recuerda que la colegiatura es de $90 por clase en 2026 y $100 desde enero de 2027 y que se paga por transferencia con comprobante; no inventes fechas límite ni montos exactos por alumno."
    + (note ? "\nEl maestro dictó esto para el aviso: " + note : "")
    + "\nDevuelve SOLO este JSON, sin texto extra: {\"title\": \"...\", \"text\": \"...\"}";
}

// Prompt para redactar el borrador de un aviso GENERAL a todo un
// curso (v42.19): el modelo recibe solo lo que dictó el maestro y los
// cursos; devuelve SOLO el JSON {title, text}. Función pura.
function buildGeneralNoticePrompt(o) {
  const courses = (o && Array.isArray(o.courseNames) ? o.courseNames : []).filter(Boolean);
  const note = (o && typeof o.note === "string" ? o.note.trim() : "");
  return "Redacta un aviso corto y amable para todos los alumnos de "
    + (courses.length ? courses.join(", ") : "sus cursos")
    + ".\nEl maestro dictó esto para el aviso: " + note + "\n"
    + "REGLAS: título de máximo 80 caracteres; mensaje de máximo 400 caracteres; tono amable y claro; usa SOLO lo que dictó el maestro, no inventes fechas, montos, enlaces ni detalles que no dictó; si lo dictado es corto, redáctalo completo sin agregar nada."
    + "\nDevuelve SOLO este JSON, sin texto extra: {\"title\": \"...\", \"text\": \"...\"}";
}

// Prompt para redactar el borrador de respuesta a una pregunta de
// alumno (v42.19, suggestQuestionAnswer): el modelo recibe la pregunta
// y la guía; devuelve SOLO el texto de la respuesta. Función pura.
function buildQuestionAnswerPrompt(o) {
  const question = (o && typeof o.question === "string" ? o.question.trim() : "");
  const studentName = (o && typeof o.studentName === "string" ? o.studentName.trim() : "");
  const courseName = (o && typeof o.courseName === "string" ? o.courseName.trim() : "");
  return "Redacta la respuesta que un maestro le daría a su alumno en el portal Gecatech.\n"
    + "Alumno: " + (studentName || "Alumno/a") + (courseName ? " (" + courseName + ")" : "") + "\n"
    + "Pregunta del alumno: " + question + "\n"
    + "REGLAS: respuesta corta y amable (máximo 400 caracteres); usa solo la guía del portal de abajo; si no lo sabes con la guía, di que el maestro lo revisará y le contestará; nunca inventes precios, horarios, enlaces ni fechas; nunca des datos de otra persona.\n"
    + "GUÍA DEL PORTAL:\n" + PORTAL_KNOWLEDGE + "\n"
    + "Devuelve SOLO el texto de la respuesta, sin comillas ni explicaciones.";
}

// Limpia la memoria de la charla que manda el cliente (v42.19):
// solo valen las últimas ASSISTANT_HISTORY_MAX entradas con pregunta
// y respuesta en texto (recortadas). Cualquier otra forma se ignora:
// el cliente no puede inyectar instrucciones ni datos de otros, y el
// tope evita que el prompt crezca sin control. Función pura.
function sanitizeAssistantHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const h of raw) {
    if (!h || typeof h !== "object") continue;
    const q = typeof h.q === "string" ? h.q.trim().slice(0, 500) : "";
    const a = typeof h.a === "string" ? h.a.trim().slice(0, 500) : "";
    if (!q && !a) continue;
    out.push({ q, a });
  }
  return out.slice(-ASSISTANT_HISTORY_MAX);
}

// Llama a Groq (endpoint compatible con OpenAI) con el prompt del
// asistente. fetch es global en Node 22, no hace falta dependencia.
// Errores con código propio: "groq-no-key" (falta el secreto),
// "groq-rate-limit" (429: límite por minuto) y "groq-error" (otros).
async function askGroq(prompt) {
  const apiKey = (process.env.GROQ_API_KEY || "").trim();
  if (!apiKey) {
    const e = new Error("sin llave de Groq configurada");
    e.code = "groq-no-key";
    throw e;
  }
  const res = await fetch(GROQ_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + apiKey },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [{ role: "user", content: prompt }],
      temperature: 0.2,
      max_tokens: 512,
    }),
  });
  if (res.status === 429) {
    const e = new Error("Groq: límite por minuto");
    e.code = "groq-rate-limit";
    throw e;
  }
  if (!res.ok) {
    const e = new Error("Groq respondió " + res.status);
    e.code = "groq-error";
    throw e;
  }
  const data = await res.json();
  const text = (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
  return String(text).trim();
}

// Reserva `units` del tope del día (usuario y total) en una sola
// transacción. Devuelve {usedToday, globalUsedToday} (conteos DESPUÉS
// de reservar). Lanza resource-exhausted si el tope por usuario (30
// unidades/día) o el total (80 unidades/día) ya está lleno; en ese caso
// no se escribe nada. Una pregunta normal reserva 1 unidad; una acción,
// 2 (ASSISTANT_ACTION_COST). Los conteos son por fecha
// (America/Chihuahua): al cambiar el día se reinician solos.
async function reserveAssistantQuota(uid, today, units) {
  const n = Math.max(1, Math.floor(units || 1));
  const globalDocId = "global-" + today;
  let usedToday = 0;
  let globalUsedToday = 0;
  await db.runTransaction(async (tx) => {
    const userRef = db.collection("assistantUsage").doc(uid);
    const globalRef = db.collection("assistantUsage").doc(globalDocId);
    const snap = await tx.get(userRef);
    const globalSnap = await tx.get(globalRef);
    const d = snap.exists ? (snap.data() || {}) : {};
    const gd = globalSnap.exists ? (globalSnap.data() || {}) : {};
    const count = d.date === today ? (d.count || 0) : 0;
    const globalCount = gd.date === today ? (gd.count || 0) : 0;
    if (globalCount + n > ASSISTANT_GLOBAL_DAILY_LIMIT) {
      throw new functions.https.HttpsError("resource-exhausted", "Ya se acabaron las preguntas de hoy, vuelve mañana.");
    }
    if (count + n > ASSISTANT_DAILY_LIMIT) {
      throw new functions.https.HttpsError("resource-exhausted", "Llegaste a 30 preguntas por hoy. Inténtalo mañana.");
    }
    usedToday = count + n;
    globalUsedToday = globalCount + n;
    tx.set(userRef, { date: today, count: usedToday }, { merge: true });
    tx.set(globalRef, { date: today, count: globalUsedToday }, { merge: true });
  });
  return { usedToday, globalUsedToday };
}

// Devuelve `units` del cupo del día cuando Groq responde 429: la
// pregunta no consumió nada de Groq, así que tampoco debe consumir el
// tope del portal. Solo resta si el conteo guardado es de hoy (y nunca
// baja de 0).
async function refundAssistantQuota(uid, today, units) {
  const n = Math.max(1, Math.floor(units || 1));
  try {
    await db.runTransaction(async (tx) => {
      const userRef = db.collection("assistantUsage").doc(uid);
      const globalRef = db.collection("assistantUsage").doc("global-" + today);
      const snap = await tx.get(userRef);
      const globalSnap = await tx.get(globalRef);
      const d = snap.exists ? (snap.data() || {}) : {};
      const gd = globalSnap.exists ? (globalSnap.data() || {}) : {};
      if (d.date === today && (d.count || 0) > 0) tx.set(userRef, { date: today, count: Math.max(0, d.count - n) }, { merge: true });
      if (gd.date === today && (gd.count || 0) > 0) tx.set(globalRef, { date: today, count: Math.max(0, gd.count - n) }, { merge: true });
    });
  } catch (e) {
    console.error("[askPortalAssistant] No se pudo devolver el cupo: " + ((e && e.message) || e));
  }
}

// Queda del tope en unidades: el menor entre lo que le queda al
// usuario (30/día) y lo que queda del total (80/día).
function assistantRemaining(usedToday, globalUsedToday) {
  return Math.max(0, Math.min(ASSISTANT_DAILY_LIMIT - usedToday, ASSISTANT_GLOBAL_DAILY_LIMIT - globalUsedToday));
}

// ---------- Alcance por rol del asistente (fase 2, v42.8) ----------
// A quién puede ver cada quien cuando el asistente HACE algo. El
// alcance se calcula en el servidor con Admin SDK (nunca se confía en
// lo que manda el cliente): admin y gestora ven todo; la maestra solo
// sus cursos (teachers/{uid}.courses); el alumno solo sus propias
// inscripciones (students con authUid == su uid). Si no es ninguno,
// role "none". La callable sigue rechazando a quien no sea admin por
// ahora (v42.6b); este alcance es lo que hace seguro abrirlo después.
async function getAssistantScope(uid) {
  // Cursos propios como maestro (v42.20, "mis cursos"): el admin y la
  // gestora también pueden impartir cursos; su doc de maestro se lee
  // aunque el rol sea admin/manager, para que "quién me debe" y "mi
  // próxima clase" sean solo SUS cursos y no todos los del portal.
  // (v42.21) Además, las CLASES propias (ownClassIds): un curso puede
  // tener varias clases de maestros distintos (Administrativo: la del
  // miércoles del admin y la del viernes de Claudia). "Mis cursos" se
  // filtra por clase, no solo por curso, para no traer los alumnos
  // de la otra clase del mismo curso.
  let teacherDoc = null;
  try {
    const tSnap = await db.collection("teachers").doc(uid).get();
    if (tSnap.exists) teacherDoc = tSnap.data() || {};
  } catch (e) { /* sin doc de maestro: sin cursos propios ni nombre */ }
  const ownCourseIds = (teacherDoc && Array.isArray(teacherDoc.courses)) ? teacherDoc.courses.filter(Boolean) : [];
  const displayName = (teacherDoc && typeof teacherDoc.name === "string") ? teacherDoc.name.trim() : "";
  let ownClassIds = [];
  try {
    const cSnap = await db.collection("classes").where("teacherId", "==", uid).get();
    cSnap.forEach(d => {
      const c = d.data() || {};
      if (c.active !== false) ownClassIds.push(d.id);
    });
  } catch (e) { ownClassIds = []; }
  const adminSnap = await db.collection("admins").doc(uid).get();
  if (adminSnap.exists) return { role: "admin", uid, ownCourseIds, ownClassIds, displayName };
  const mgrSnap = await db.collection("managers").doc(uid).get();
  if (mgrSnap.exists) return { role: "manager", uid, ownCourseIds, ownClassIds, displayName };
  if (teacherDoc) {
    return { role: "teacher", uid, courseIds: ownCourseIds, ownCourseIds, ownClassIds, displayName };
  }
  const ownSnap = await db.collection("students").where("authUid", "==", uid).get();
  const enrollments = [];
  ownSnap.forEach(d => enrollments.push({ id: d.id, ...(d.data() || {}) }));
  if (enrollments.length) {
    const ids = [...new Set(enrollments.map(e => e.courseId).filter(Boolean))];
    const classIds = [...new Set(enrollments.map(e => e.classId).filter(Boolean))];
    const firstName = (enrollments[0] && typeof enrollments[0].name === "string") ? enrollments[0].name.trim() : "";
    return { role: "student", uid, enrollments, ownCourseIds: ids, ownClassIds: classIds, displayName: firstName };
  }
  return { role: "none", uid, ownCourseIds: [], ownClassIds: [], displayName: "" };
}

// Cursos del portal (id + nombre + fecha de inicio) para el prompt y
// para resolver cursos por nombre. Lectura defensiva: si falla, lista
// vacía (el modelo contesta sin nombres y el servidor rechaza el curso
// que no encuentre).
async function loadAssistantCourses() {
  try {
    const snap = await db.collection("courses").get();
    const out = [];
    snap.forEach(d => {
      const c = d.data() || {};
      out.push({ id: d.id, name: String(c.name || ""), startDate: String(c.startDate || "").slice(0, 10) });
    });
    return out;
  } catch (e) {
    console.error("[askPortalAssistant] No se pudo cargar la lista de cursos: " + ((e && e.message) || e));
    return [];
  }
}

// Resuelve un curso por id exacto o por nombre (sin acentos ni
// mayúsculas, igual que normPersonName). Devuelve el curso, null si no
// hay ninguno, o {ambiguous:true, names:[...]} si el nombre casa con
// varios (entonces no se adivina).
function resolveAssistantCourse(courses, ref) {
  const r = String(ref || "").trim();
  if (!r) return null;
  const byId = (courses || []).find(c => c.id === r);
  if (byId) return byId;
  const n = normPersonName(r);
  if (!n) return null;
  const cands = (courses || []).filter(c => {
    const cn = normPersonName(c.name || "");
    return cn === n || cn.includes(n) || (n.length >= 4 && cn.startsWith(n));
  });
  if (cands.length === 1) return cands[0];
  if (cands.length > 1) return { ambiguous: true, names: cands.map(c => c.name) };
  return null;
}

// "Mis cursos" como valor de curso en una acción (v42.20): resuelve lo
// que pide el modelo en `params.course` (o en `params.courses`).
// Devuelve {kind:"all"} si no se pidió curso o se pidió "all"/"todos"
// (todo el alcance, como antes); {kind:"mine"} si pidió "mis cursos"
// (también "mis", "mios", "mi curso"); {kind:"course", course} si es
// un curso real; {kind:"notfound", ref} / {kind:"ambiguous", names} si
// no se resuelve. Función pura (sin Firestore) para probarla en Node.
function resolveAssistantCourseRef(courses, ref) {
  if (ref == null || String(ref).trim() === "") return { kind: "all" };
  const n = normPersonName(ref);
  if (n === "all" || n === "todos") return { kind: "all" };
  if (n === "mis cursos" || n === "mis" || n === "mios" || n === "mi curso") return { kind: "mine" };
  const found = resolveAssistantCourse(courses, ref);
  if (!found) return { kind: "notfound", ref: String(ref).slice(0, 60) };
  if (found.ambiguous) return { kind: "ambiguous", names: found.names };
  return { kind: "course", course: found };
}

// Ids de curso de una resolución (v42.20): "all" → null (sin filtro);
// "course" → [id]; "mine" → los cursos propios del alcance
// (scope.ownCourseIds) y, si quien pregunta no tiene cursos propios
// registrados (admin sin doc de maestro), null con fellBack=true para
// que la respuesta diga que se muestran todos. Función pura.
function assistantCourseIdsForRef(scope, ref) {
  if (!ref || ref.kind === "all") return { courseIds: null, fellBack: false };
  if (ref.kind === "course") return { courseIds: [ref.course.id], fellBack: false };
  const own = (scope && Array.isArray(scope.ownCourseIds)) ? scope.ownCourseIds.filter(Boolean) : [];
  if (own.length) return { courseIds: own.slice(), fellBack: false };
  return { courseIds: null, fellBack: true };
}

// Nombres de unos ids de curso para las respuestas (v42.20). Función pura.
function assistantCourseNames(courses, courseIds) {
  return (courseIds || []).map(cid => {
    const c = (courses || []).find(x => x.id === cid);
    return (c && c.name) || "Curso";
  });
}

// Nombre de un día de la semana en español (v42.21): los días de las
// clases usan la numeración de JS (0 = domingo … 6 = sábado), igual
// que nextClassOccurrence. Función pura.
function assistantWeekdayEs(day) {
  const names = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
  return Number.isInteger(day) && day >= 0 && day <= 6 ? names[day] : "";
}

// Ids de clase de una resolución "mine" (v42.21): si quien pregunta
// tiene clases propias registradas (scope.ownClassIds), sus ids; si
// no, null (sin filtro por clase: el alcance sigue siendo por curso,
// como en v42.20). Solo vale para kind "mine". Función pura.
function assistantClassIdsForRef(scope, ref) {
  if (!ref || ref.kind !== "mine") return null;
  const own = (scope && Array.isArray(scope.ownClassIds)) ? scope.ownClassIds.filter(Boolean) : [];
  return own.length ? own.slice() : null;
}

// ¿La ficha pertenece a una de las clases pedidas? (v42.21) Sin
// classIds: sí (sin filtro). Con classId en la ficha: directo. Sin
// classId (ficha vieja): su clase por defecto en ese curso (la más
// antigua activa de su maestro, igual que en el resto del servidor).
// Función pura.
function assistantStudentInClasses(st, classIds, classes) {
  if (!classIds || !classIds.length) return true;
  const cid = st && typeof st.classId === "string" ? st.classId.trim() : "";
  if (cid) return classIds.includes(cid);
  const def = assistantDefaultClass(classes || [], st.courseId, (st && st.teacherId) || null);
  return !!(def && classIds.includes(def.id));
}

// Partes del rótulo de unas clases propias (v42.21): "Nombre del
// curso" y, cuando ese curso tiene OTRAS clases activas que no son
// del que pregunta, " — día" para distinguirlas (por ejemplo el
// Administrativo del miércoles frente al del viernes). Función pura.
function assistantClassLabelParts(courses, classes, classIds) {
  const ids = (classIds || []).filter(Boolean);
  const out = [];
  for (const cid of ids) {
    const cl = (classes || []).find(c => c && c.id === cid);
    if (!cl) continue;
    const course = (courses || []).find(c => c.id === cl.courseId);
    const name = (course && course.name) || "Curso";
    const others = (classes || []).filter(c => c && c.courseId === cl.courseId && c.active !== false && c.id !== cid);
    const day = Array.isArray(cl.days) && cl.days.length ? assistantWeekdayEs(cl.days[0]) : "";
    out.push(name + (others.length && day ? " — " + day : ""));
  }
  return out;
}

// Rótulo del alcance por clase para las respuestas (v42.21): "tus
// clases (A, B — miércoles)". Vacío si no hay clases propias.
// Función pura.
function assistantClassScopeLabel(courses, classes, classIds) {
  const parts = assistantClassLabelParts(courses, classes, classIds);
  return parts.length ? "tus clases (" + parts.join(", ") + ")" : "";
}

// Semanas que le faltan por pagar a un alumno hasta hoy (puro): la
// misma cuenta que missingPayWeeks del cliente y paymentEntryWeek del
// servidor — desde la semana de ingreso hasta la semana cuya fecha de
// clase es <= hoy; no cuentan las pagadas ni las pendientes.
function assistantMissingWeeks(courseStart, studentStart, paidWeeks, pendingWeeks, todayYMD) {
  const cs = String(courseStart || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cs) || !todayYMD) return [];
  const entry = paymentEntryWeek(cs, studentStart);
  const paid = new Set(paidWeeks || []);
  const pending = new Set(pendingWeeks || []);
  const missing = [];
  for (let n = entry; ; n++) {
    const d = paymentWeekDate(cs, n);
    if (!d || d > todayYMD) break;
    if (!paid.has(n) && !pending.has(n)) missing.push(n);
  }
  return missing;
}

// Monto que suman unas semanas según SU fecha de clase ($90 en 2026,
// $100 desde enero de 2027). Puro.
function assistantAmountForWeeks(courseStart, weeks) {
  return (weeks || []).reduce((sum, w) => sum + paymentPriceForWeekDate(paymentWeekDate(courseStart, w)), 0);
}

// Fichas visibles para el alcance, sin archivados, con sus semanas
// pagadas y pendientes. Admin y gestora: todas; maestra: solo
// teacherId == su uid. La fecha de inicio del curso se resuelve con el
// mapa de cursos (con respaldo en la fecha de ingreso del alumno,
// igual que createStudentPayment).
async function loadAssistantVisibleStudents(scope, courses) {
  const courseById = {};
  (courses || []).forEach(c => { courseById[c.id] = c; });
  let snap;
  if (scope.role === "teacher") {
    snap = await db.collection("students").where("teacherId", "==", scope.uid).get();
  } else {
    snap = await db.collection("students").get();
  }
  const rows = [];
  snap.forEach(d => rows.push({ id: d.id, ...(d.data() || {}) }));
  const out = [];
  for (const st of rows) {
    if (st.archived === true) continue;
    const psnap = await db.collection("students").doc(st.id).collection("payments").get();
    const paidWeeks = [];
    const pendingWeeks = [];
    psnap.forEach(p => {
      const pd = p.data() || {};
      if (pd.status === "confirmado") (Array.isArray(pd.weeks) ? pd.weeks : []).forEach(w => paidWeeks.push(w));
      else if (pd.status === "pendiente") (Array.isArray(pd.weeks) ? pd.weeks : []).forEach(w => pendingWeeks.push(w));
    });
    const course = courseById[st.courseId || ""] || null;
    const courseStart = String(st.classStartDate || "").slice(0, 10) || (course && course.startDate) || String(st.startDate || "").slice(0, 10); // v42.51: base de su grupo
    out.push({
      id: st.id,
      name: st.name || "Alumno/a",
      courseId: st.courseId || "",
      courseName: (course && course.name) || "Curso",
      classId: st.classId || "",
      teacherId: st.teacherId || "",
      courseStart,
      studentStart: String(st.startDate || "").slice(0, 10),
      paidWeeks,
      pendingWeeks,
    });
  }
  return out;
}

// Deudores dentro del alcance: {debtors:[{studentId, name, courseId,
// courseName, missingWeeks, amount}], totalOwed, count}. Filtros
// opcionales: courseId y week (solo deudores que deban ESA semana) y
// classIds (v42.21, solo las fichas de esas clases).
// Máximo 50 en la respuesta (ordenados por curso y nombre); el conteo
// total es de todos los que deben, haya tope o no.
async function loadAssistantDebtors(scope, courses, opts) {
  const o = opts || {};
  const students = await loadAssistantVisibleStudents(scope, courses);
  const today = paymentDayYMDChihuahua(Date.now());
  // (v42.21) Con filtro por clase, se cargan las clases para la
  // ficha vieja sin classId (su clase por defecto).
  const classes = (o.classIds && o.classIds.length) ? await loadAssistantClasses() : [];
  const list = [];
  for (const st of students) {
    if (o.courseId && st.courseId !== o.courseId) continue;
    if (o.courseIds && o.courseIds.length && !o.courseIds.includes(st.courseId)) continue;
    if (o.classIds && o.classIds.length && !assistantStudentInClasses(st, o.classIds, classes)) continue;
    const missing = assistantMissingWeeks(st.courseStart, st.studentStart, st.paidWeeks, st.pendingWeeks, today);
    if (!missing.length) continue;
    if (o.week && !missing.includes(o.week)) continue;
    list.push({
      studentId: st.id,
      name: st.name,
      courseId: st.courseId,
      courseName: st.courseName,
      missingWeeks: missing,
      amount: assistantAmountForWeeks(st.courseStart, missing),
    });
  }
  list.sort((a, b) => (a.courseName + a.name).localeCompare(b.courseName + b.name, "es"));
  const totalOwed = list.reduce((s, d) => s + d.amount, 0);
  return { debtors: list.slice(0, 50), totalOwed, count: list.length };
}

// Deuda del propio alumno: sus inscripciones (del alcance) con las
// semanas que le faltan y el monto. Nunca se devuelve nada de otros.
async function loadAssistantOwnDebt(scope, courses) {
  const courseById = {};
  (courses || []).forEach(c => { courseById[c.id] = c; });
  const today = paymentDayYMDChihuahua(Date.now());
  const out = [];
  for (const st of (scope.enrollments || [])) {
    if (st.archived === true) continue;
    const psnap = await db.collection("students").doc(st.id).collection("payments").get();
    const paidWeeks = [];
    const pendingWeeks = [];
    psnap.forEach(p => {
      const pd = p.data() || {};
      if (pd.status === "confirmado") (Array.isArray(pd.weeks) ? pd.weeks : []).forEach(w => paidWeeks.push(w));
      else if (pd.status === "pendiente") (Array.isArray(pd.weeks) ? pd.weeks : []).forEach(w => pendingWeeks.push(w));
    });
    const course = courseById[st.courseId || ""] || null;
    const courseStart = String(st.classStartDate || "").slice(0, 10) || (course && course.startDate) || String(st.startDate || "").slice(0, 10); // v42.51: base de su grupo
    const missing = assistantMissingWeeks(courseStart, String(st.startDate || "").slice(0, 10), paidWeeks, pendingWeeks, today);
    out.push({
      studentId: st.id,
      courseId: st.courseId || "",
      courseName: (course && course.name) || "Curso",
      missingWeeks: missing,
      amount: assistantAmountForWeeks(courseStart, missing),
    });
  }
  return out;
}

// Temario y corrección manual de un curso (v42.19): se leen de
// courses/{id}/private/config con Admin SDK, igual que
// getStudentCourseMaterials. Sin config: sin temario ni corrección.
async function loadAssistantCourseConfig(courseId) {
  try {
    const snap = await db.collection("courses").doc(courseId).collection("private").doc("config").get();
    if (!snap.exists) return { syllabus: [], manualWeek: undefined };
    const cfg = snap.data() || {};
    return {
      syllabus: Array.isArray(cfg.syllabus) ? cfg.syllabus : [],
      manualWeek: typeof cfg.manualWeek === "number" ? cfg.manualWeek : undefined,
    };
  } catch (e) {
    console.error("[askPortalAssistant] No se pudo leer la config de " + courseId + ": " + ((e && e.message) || e));
    return { syllabus: [], manualWeek: undefined };
  }
}

// Todas las clases (id + datos) para el asistente: se filtran en
// memoria por alcance. Lectura defensiva: si falla, lista vacía.
async function loadAssistantClasses() {
  try {
    const snap = await db.collection("classes").get();
    const out = [];
    snap.forEach(d => out.push({ id: d.id, ...(d.data() || {}) }));
    return out;
  } catch (e) {
    console.error("[askPortalAssistant] No se pudieron leer las clases: " + ((e && e.message) || e));
    return [];
  }
}

// Clase por defecto de un curso (v42.19): la más antigua activa; si se
// da teacherId, solo de ese maestro. Igual que la clase por defecto
// que usa getStudentCourseMaterials para la zona horaria.
function assistantDefaultClass(classes, courseId, teacherId) {
  const mine = (classes || []).filter(c => c.courseId === courseId && c.active !== false && (!teacherId || c.teacherId === teacherId));
  mine.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return mine.length ? mine[0] : null;
}

// ms de desfase de una zona en un instante (v42.19): la hora de pared
// que marca la zona menos el instante UTC. Puro.
function zoneOffsetMsAt(tz, utcMs) {
  const zone = isValidTimeZone(tz) ? tz : DEFAULT_CLASS_TIMEZONE;
  try {
    const dtf = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
    const parts = dtf.formatToParts(new Date(utcMs));
    const get = (t) => parseInt((parts.find(p => p.type === t) || {}).value || "0", 10);
    // La hora de pared leída como UTC menos el instante: el desfase
    // (negativo al oeste de UTC). Con Date.UTC no depende de la zona
    // local del servidor. Se devuelve null si Intl falla.
    const asUTC = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
    return asUTC - Math.floor(utcMs / 1000) * 1000;
  } catch (e) { return null; }
}

// Instante (ms) de una hora de pared en una zona (v42.19): se estima
// con el desfase y se corrige una segunda vez por si cruza un cambio
// de horario. Puro. Null si la fecha o la hora no se pueden leer.
function zoneWallToInstantMs(tz, ymd, hh, mm) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ""));
  if (!m || !Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  // Date.UTC rueda las fechas inválidas (mes 13, día 40); se validan.
  const yy = +m[1], mo = +m[2], dd = +m[3];
  if (mo < 1 || mo > 12 || dd < 1 || dd > new Date(Date.UTC(yy, mo, 0)).getUTCDate()) return null;
  const zone = isValidTimeZone(tz) ? tz : DEFAULT_CLASS_TIMEZONE;
  const guessUTC = Date.UTC(yy, mo - 1, dd, hh, mm);
  const off1 = zoneOffsetMsAt(zone, guessUTC);
  if (off1 === null) return null;
  const instant = guessUTC - off1;
  const off2 = zoneOffsetMsAt(zone, instant);
  if (off2 === null) return null;
  // Segunda pasada solo corrige el cambio de horario entre la
  // estimación y el instante real (normalmente 0).
  return instant + (off1 - off2);
}

// Próxima fecha (YYYY-MM-DD) e instante de una clase (v42.19): días
// 0-6 (domingo=0, igual que el cliente), hora "HH:MM", zona IANA.
// Busca en los próximos 8 días (cubre la semana); si la clase de hoy
// ya empezó, devuelve la siguiente. Puro. Null sin días ni hora.
function nextClassOccurrence(days, startTime, tz, nowMs) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(startTime || "").trim());
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (hh > 23 || mm > 59) return null;
  const daySet = new Set((Array.isArray(days) ? days : []).filter(d => Number.isInteger(d) && d >= 0 && d <= 6));
  if (!daySet.size) return null;
  const zone = isValidTimeZone(tz) ? tz : DEFAULT_CLASS_TIMEZONE;
  const todayYMD = paymentDayYMDInZone(nowMs, zone);
  if (!todayYMD) return null;
  for (let i = 0; i < 8; i++) {
    const ymd = paymentFmtYMD(paymentParseYMD(todayYMD) + i * 86400000);
    if (!ymd) continue;
    const wd = new Date(ymd + "T00:00:00Z").getUTCDay();
    if (!daySet.has(wd)) continue;
    const instant = zoneWallToInstantMs(zone, ymd, hh, mm);
    if (instant != null && instant > nowMs) return { ymd, instant };
  }
  return null;
}

// Nombre corto de una zona para la respuesta (v42.19). Puro.
function classZoneShortName(tz) {
  const z = String(tz || "");
  if (z === "America/Chihuahua") return "hora de Chihuahua";
  if (z === "America/Ciudad_Juarez") return "hora de Juárez";
  if (z === "America/Mexico_City") return "hora de Ciudad de México";
  if (z === "America/Monterrey") return "hora de Monterrey";
  if (z === "America/Mazatlan") return "hora de Mazatlán";
  if (z === "America/Hermosillo") return "hora de Hermosillo";
  if (z === "America/Tijuana") return "hora de Tijuana";
  if (z === "America/Cancun") return "hora de Cancún";
  if (z === "America/Merida") return "hora de Mérida";
  if (z === "America/Guadalajara") return "hora de Guadalajara";
  return z ? ("hora de " + z) : "";
}

// Fecha de una clase en español (v42.19): "martes 9 de diciembre,
// 8:00 p. m.". Puro.
function formatClassDateEs(instant, tz, startTime) {
  const zone = isValidTimeZone(tz) ? tz : DEFAULT_CLASS_TIMEZONE;
  let dayPart = "";
  try {
    // Se arma por partes para que quede "Martes 8 de diciembre"
    // (el formato directo de Intl pone coma tras el día de semana).
    const parts = {};
    for (const part of new Intl.DateTimeFormat("es-MX", { timeZone: zone, weekday: "long", day: "numeric", month: "long" }).formatToParts(new Date(instant))) parts[part.type] = part.value;
    if (parts.weekday && parts.day && parts.month) {
      const wd = parts.weekday.charAt(0).toUpperCase() + parts.weekday.slice(1);
      dayPart = wd + " " + parts.day + " de " + parts.month;
    }
  } catch (e) { dayPart = ""; }
  const m = /^(\d{1,2}):(\d{2})/.exec(String(startTime || "").trim());
  let timePart = String(startTime || "");
  if (m) {
    const hh = parseInt(m[1], 10);
    const h12 = ((hh + 11) % 12) + 1;
    timePart = h12 + ":" + m[2] + (hh < 12 ? " a. m." : " p. m.");
  }
  return (dayPart ? dayPart + ", " : "") + timePart;
}

// Semana y temas de un curso para el asistente (v42.19): la semana
// real (manualWeek de private/config o automática por fecha EN LA ZONA
// HORARIA DE LA CLASE, igual que getStudentCourseMaterials) y los
// temas de esa semana del temario. `course` es de loadAssistantCourses
// (id, name, startDate). `opts` lleva {enrollment, teacherId}:
// enrollment es la ficha del alumno cuando quien pregunta es alumno
// (regla de visibilidad: solo su semana actual y las pasadas desde que
// entró, nunca futuras ni anteriores a su ingreso); teacherId es el
// uid de la maestra para tomar su clase por defecto. Devuelve
// {courseName, week, totalWeeks, currentWeek, module, topics,
// weekSource, denied}: denied explica por qué no se puede mostrar esa
// semana (alumno) o por qué no hay semana (sin temario o sin inicio).
async function loadAssistantCourseWeek(course, classes, weekOpt, opts) {
  const o = opts || {};
  const courseName = (course && course.name) || "Curso";
  const cfg = await loadAssistantCourseConfig(course.id);
  // El plan de semanas se busca por id de curso ("industrial",
  // "administrativo"); si el id no está en el plan, por el nombre.
  const planKey = PAYMENT_WEEK_PLAN[course.id] ? course.id : (String(course.name || "").toLowerCase().includes("industrial") ? "industrial" : String(course.name || "").toLowerCase().includes("administrativo") ? "administrativo" : course.id);
  const calendar = buildPaymentWeekCalendar(planKey, cfg.syllabus);
  if (!calendar.length) {
    return { courseName, week: null, totalWeeks: 0, currentWeek: null, module: "", topics: [], weekSource: null, denied: "En " + courseName + " aún no hay temario cargado, así que no puedo decirte qué tema toca." };
  }
  let classDoc = null;
  if (o.enrollment && o.enrollment.classId) {
    classDoc = (classes || []).find(c => c.id === String(o.enrollment.classId)) || null;
  }
  if (!classDoc) {
    classDoc = assistantDefaultClass(classes, course.id, o.teacherId || (o.enrollment && o.enrollment.teacherId) || null);
  }
  const tz = classTimezoneOfServer(classDoc);
  const todayYMD = paymentDayYMDInZone(Date.now(), tz);
  // v42.51: semana del grupo (clase del alumno o de la maestra),
  // misma precedencia que el portal; la por defecto es la más
  // antigua de su (maestra, curso).
  const siblingClasses = (classes || []).filter(c => c.courseId === course.id && c.active !== false && (!classDoc || c.teacherId === classDoc.teacherId))
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  const classIsDefault = !classDoc || (siblingClasses.length > 0 && siblingClasses[0].id === classDoc.id);
  const groupWeek = groupWeekIdx(classDoc, classIsDefault, String(course.startDate || "").slice(0, 10), cfg.manualWeek, calendar, todayYMD);
  const effIdx = groupWeek.weekIdx;
  if (effIdx == null) {
    return { courseName, week: null, totalWeeks: calendar.length, currentWeek: null, module: "", topics: [], weekSource: null, denied: "En " + courseName + " aún no se puede calcular la semana (falta elegir la semana actual del grupo en Mis clases)." };
  }
  const currentWeek = effIdx + 1;
  let week = currentWeek;
  if (weekOpt != null) {
    const w = parseInt(weekOpt, 10);
    if (!Number.isInteger(w) || w < 1 || w > calendar.length) {
      return { courseName, week: null, totalWeeks: calendar.length, currentWeek, module: "", topics: [], weekSource: null, denied: "Ese curso solo tiene " + calendar.length + (calendar.length === 1 ? " semana" : " semanas") + "." };
    }
    week = w;
  }
  if (o.enrollment) {
    const groupStart = classDoc && /^\d{4}-\d{2}-\d{2}$/.test(String(classDoc.startDate || "").slice(0, 10)) ? String(classDoc.startDate).slice(0, 10) : "";
    const entryWeek = materialEntryWeek1Based(groupStart || String(course.startDate || "").slice(0, 10), String(o.enrollment.startDate || "").slice(0, 10)); // v42.51
    if (week > currentWeek) {
      return { courseName, week: null, totalWeeks: calendar.length, currentWeek, module: "", topics: [], weekSource: null, denied: "Todavía no llegas a la semana " + week + " de " + courseName + ": vas en la semana " + currentWeek + "." };
    }
    if (entryWeek != null && week < entryWeek) {
      return { courseName, week: null, totalWeeks: calendar.length, currentWeek, module: "", topics: [], weekSource: null, denied: "La semana " + week + " de " + courseName + " es de antes de que entraras (entraste en la semana " + entryWeek + ")." };
    }
  }
  const entry = calendar[week - 1];
  return {
    courseName,
    week,
    totalWeeks: calendar.length,
    currentWeek,
    module: entry.module || "",
    topics: entry.topics || [],
    weekSource: groupWeek.source, // v42.51
    denied: null,
  };
}

// Próxima clase por curso para el asistente (v42.19): la siguiente
// fecha de cada curso del alcance, en la zona horaria de su clase.
// `courseIds` son los cursos a mirar; `ownClassByCourse` da la clase
// del alumno por curso (su clase, no cualquier clase del curso); las
// clases que llegan ya vienen filtradas por alcance (la maestra solo
// las suyas). Devuelve [{courseId, courseName, ymd, instant, startTime,
// endTime, timezone}] ordenado por fecha. Sin horario, el curso queda
// fuera de la lista.
async function loadAssistantNextClass(courses, classes, courseIds, ownClassByCourse) {
  const courseById = {};
  (courses || []).forEach(c => { courseById[c.id] = c; });
  const nowMs = Date.now();
  const out = [];
  for (const cid of (courseIds || [])) {
    const course = courseById[cid];
    if (!course) continue;
    let classDocs = [];
    if (ownClassByCourse && ownClassByCourse[cid]) {
      classDocs = [ownClassByCourse[cid]];
    } else {
      classDocs = (classes || []).filter(c => c.courseId === cid && c.active !== false);
    }
    let best = null;
    for (const cl of classDocs) {
      const occ = nextClassOccurrence(cl.days, cl.startTime, classTimezoneOfServer(cl), nowMs);
      if (!occ) continue;
      if (!best || occ.instant < best.instant) {
        best = { courseId: cid, courseName: course.name || "Curso", ymd: occ.ymd, instant: occ.instant, startTime: cl.startTime || "", endTime: cl.endTime || "", timezone: classTimezoneOfServer(cl) };
      }
    }
    if (best) out.push(best);
  }
  out.sort((a, b) => a.instant - b.instant);
  return out;
}

// Alumnos al corriente dentro del alcance (v42.19): sin semanas por
// pagar hasta hoy (misma cuenta que list_debtors). Máximo 50 en la
// respuesta; el conteo total es de todos los que van al corriente.
async function loadAssistantCurrent(scope, courses, opts) {
  const o = opts || {};
  const students = await loadAssistantVisibleStudents(scope, courses);
  const today = paymentDayYMDChihuahua(Date.now());
  // (v42.21) Con filtro por clase, se cargan las clases para la
  // ficha vieja sin classId (su clase por defecto).
  const classes = (o.classIds && o.classIds.length) ? await loadAssistantClasses() : [];
  const list = [];
  for (const st of students) {
    if (o.courseId && st.courseId !== o.courseId) continue;
    if (o.courseIds && o.courseIds.length && !o.courseIds.includes(st.courseId)) continue;
    if (o.classIds && o.classIds.length && !assistantStudentInClasses(st, o.classIds, classes)) continue;
    const missing = assistantMissingWeeks(st.courseStart, st.studentStart, st.paidWeeks, st.pendingWeeks, today);
    if (missing.length) continue;
    list.push({ studentId: st.id, name: st.name, courseId: st.courseId, courseName: st.courseName });
  }
  list.sort((a, b) => (a.courseName + a.name).localeCompare(b.courseName + b.name, "es"));
  return { students: list.slice(0, 50), count: list.length };
}

// Firma de un aviso por curso (igual que avSignerForCourse del
// cliente): la maestra de ese curso; si no se encuentra, quien pregunta
// (su nombre de perfil o "Administrador"). Devuelve {courseId,
// teacherId, teacherName} por curso.
async function resolveNoticeSigners(courseIds, fallbackUid) {
  const tsnap = await db.collection("teachers").get();
  const teachers = [];
  tsnap.forEach(d => teachers.push({ uid: d.id, ...(d.data() || {}) }));
  let fallbackName = "Administrador";
  try {
    const me = teachers.find(t => t.uid === fallbackUid);
    if (me && me.name) fallbackName = me.name;
  } catch (e) { /* sin nombre: "Administrador" */ }
  return (courseIds || []).map(cid => {
    // (v42.21) Si quien pide el aviso imparte ese curso, firma él
    // (un curso puede tener dos maestros: sin esto, el aviso del admin
    // para su Administrativo del miércoles podía firmarlo Claudia).
    const owner = teachers.find(t => t.uid === fallbackUid && Array.isArray(t.courses) && t.courses.includes(cid))
      || teachers.find(t => Array.isArray(t.courses) && t.courses.includes(cid));
    if (owner) return { courseId: cid, teacherId: owner.uid, teacherName: owner.name || "Maestro/a" };
    return { courseId: cid, teacherId: fallbackUid, teacherName: fallbackName };
  });
}

// Redacta el texto de un aviso con Groq (v42.19): `promptFn` es la
// función que construye el prompt (buildNoticeDraftPrompt para
// deudores, buildGeneralNoticePrompt para el aviso general) y
// `fallback` el texto seguro si Groq no devuelve un JSON válido. Si
// Groq da 429, devuelve la unidad extra de la acción y lanza
// resource-exhausted. Devuelve {title, text}.
async function draftNoticeTextWithGroq(uid, today, promptFn, promptArg, fallback) {
  let title = fallback.title;
  let text = fallback.text;
  try {
    const draftText = await askGroq(promptFn(promptArg));
    const parsed = extractAssistantAction(draftText) || (() => { try { return JSON.parse(draftText.trim()); } catch (e) { return null; } })();
    if (parsed && typeof parsed.title === "string" && parsed.title.trim() && typeof parsed.text === "string" && parsed.text.trim()) {
      title = parsed.title.trim().slice(0, 100);
      text = parsed.text.trim().slice(0, 600);
    }
  } catch (e) {
    if (e && e.code === "groq-rate-limit") {
      // 429 al redactar: se devuelve la unidad extra de la acción y
      // se le dice que intente en un momento (la unidad de la
      // pregunta ya se usó).
      await refundAssistantQuota(uid, today, ASSISTANT_ACTION_COST - 1);
      throw new functions.https.HttpsError("resource-exhausted", "El asistente está ocupado en este momento. Inténtalo de nuevo en un momento.");
    }
    console.error("[askPortalAssistant] No se pudo redactar el borrador, se usa el texto seguro: " + ((e && e.message) || e));
  }
  return { title, text };
}

// Guarda un borrador de aviso en assistantDrafts (v42.19): lo usan el
// aviso a deudores y el aviso general. Solo lo publica
// assistantConfirmAction, con un toque del usuario. Devuelve el id.
async function saveAssistantNoticeDraft(uid, scope, o) {
  const signers = await resolveNoticeSigners(o.courseIds, uid);
  const draftRef = await db.collection("assistantDrafts").add({
    uid,
    role: scope.role,
    kind: o.kind || "debtors",
    title: o.title,
    text: o.text,
    courseIds: o.courseIds,
    courseNames: o.courseNames,
    classIds: Array.isArray(o.classIds) ? o.classIds : [],
    signers,
    debtorCount: o.debtorCount || 0,
    status: "pending",
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  });
  return draftRef.id;
}


// Calificación de la materia en el asistente (v42.52): el alumno solo
// recibe SUS calificaciones PUBLICADAS; la maestra solo las de sus
// grupos (borradores marcados como borrador); admin y gestora ven
// todo (la gestora solo lee, igual que en el portal). Nunca se dice
// el total de semanas del curso. Formato puro, para probarlo en Node:
// groups = [{courseName, studentName (null si es el propio alumno),
// grades: [{subjectIndex, subjectName, grade, published}]}].
function formatAssistantSubjectGrade(n) {
  if (typeof n !== "number" || isNaN(n)) return "";
  const v = Math.round(n * 10) / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
}
function assistantSubjectGradesAnswer(role, groups) {
  const list = (groups || []).filter(g => g && Array.isArray(g.grades) && g.grades.length);
  if (!list.length) {
    return role === "student"
      ? "Todavía no tienes calificaciones de materia publicadas. Cuando tu maestro publique la primera, la verás en Material y tareas, en 'Mis calificaciones'."
      : "Todavía no hay calificaciones de materia capturadas en ese alcance. Se capturan en la página de la clase, en 'Calificación de la materia'.";
  }
  if (role === "student") {
    const lines = list.map(g => {
      const gs = g.grades.slice().sort((a, b) => a.subjectIndex - b.subjectIndex)
        .map(x => (x.subjectName || ("Materia " + (x.subjectIndex + 1))) + ": " + formatAssistantSubjectGrade(x.grade));
      return g.courseName + " — " + gs.join("; ");
    });
    return "Tus calificaciones publicadas: " + lines.join(". ") + ".";
  }
  // Maestra/admin/gestora: por curso y materia, con nombres. Tope de
  // alumnos por materia para que la respuesta no se haga eterna.
  const byKey = {};
  list.forEach(g => {
    g.grades.forEach(x => {
      const key = g.courseName + "|" + x.subjectIndex;
      if (!byKey[key]) byKey[key] = { courseName: g.courseName, subjectIndex: x.subjectIndex, subjectName: x.subjectName || ("Materia " + (x.subjectIndex + 1)), rows: [] };
      byKey[key].rows.push({ name: g.studentName || "Alumno/a", grade: x.grade, published: x.published === true });
    });
  });
  const blocks = Object.values(byKey)
    .sort((a, b) => a.courseName.localeCompare(b.courseName, "es") || a.subjectIndex - b.subjectIndex)
    .map(b => {
      const rows = b.rows.sort((x, y) => x.name.localeCompare(y.name, "es"));
      const shown = rows.slice(0, 15).map(r => r.name + " " + formatAssistantSubjectGrade(r.grade) + (r.published ? "" : " (borrador)"));
      const extra = rows.length > 15 ? " y " + (rows.length - 15) + " más" : "";
      return b.courseName + " · Materia " + (b.subjectIndex + 1) + " " + b.subjectName + ": " + shown.join(", ") + extra;
    });
  return "Calificaciones de la materia: " + blocks.join(". ") + ".";
}
// Lee las calificaciones dentro del alcance de quien pregunta. El
// alumno: solo sus fichas y solo publicadas. La maestra: solo fichas
// con su teacherId. Admin/gestora: todas (con tope de fichas).
async function loadAssistantSubjectGrades(scope, courses, courseIds) {
  const courseName = (cid) => {
    const c = (courses || []).find(x => x.id === cid);
    return (c && c.name) || "Curso";
  };
  const readGrades = async (studentId, onlyPublished) => {
    let q = db.collection("students").doc(studentId).collection("subjectGrades");
    if (onlyPublished) q = q.where("published", "==", true);
    const snap = await q.get();
    const out = [];
    snap.forEach(d => {
      const g = d.data() || {};
      if (typeof g.grade === "number" && Number.isInteger(g.subjectIndex)) out.push(g);
    });
    return out;
  };
  if (scope.role === "student") {
    const groups = [];
    for (const enr of (scope.enrollments || [])) {
      if (courseIds && !courseIds.includes(enr.courseId)) continue;
      if (enr.archived === true) continue;
      const grades = await readGrades(enr.id, true);
      if (grades.length) groups.push({ courseName: courseName(enr.courseId), studentName: null, grades });
    }
    return groups;
  }
  let students = [];
  if (scope.role === "teacher") {
    const snap = await db.collection("students").where("teacherId", "==", scope.uid).get();
    snap.forEach(d => students.push({ id: d.id, ...(d.data() || {}) }));
  } else {
    const snap = await db.collection("students").limit(300).get();
    snap.forEach(d => students.push({ id: d.id, ...(d.data() || {}) }));
  }
  students = students.filter(st => st.archived !== true && (!courseIds || courseIds.includes(st.courseId)));
  const groups = [];
  for (const st of students.slice(0, 200)) {
    const grades = await readGrades(st.id, false);
    if (grades.length) groups.push({ courseName: courseName(st.courseId), studentName: st.name || "Alumno/a", grades });
  }
  return groups;
}

// Ejecuta una acción del asistente (fase 2). Devuelve {answer, action}:
// `answer` es el texto corto en español para el chat; `action` son los
// datos estructurados para que el portal los pinte (listas) o pida
// confirmación (borrador de aviso). NUNCA mueve dinero ni borra nada:
// la única escritura de esta función es el borrador de aviso en
// assistantDrafts (que solo se publica con assistantConfirmAction, con
// un toque del usuario). `params` son los del JSON del modelo, ya
// validados aquí (nunca se confía en el modelo: los cursos se resuelven
// contra la lista real y el alcance se vuelve a comprobar).
async function runAssistantAction(uid, scope, action, params, today) {
  const name = action && action.action;
  const courses = await loadAssistantCourses();
  const courseById = {};
  courses.forEach(c => { courseById[c.id] = c; });
  const deny = (msg) => { throw new functions.https.HttpsError("permission-denied", msg); };

  if (name === "list_debtors") {
    if (scope.role === "student" || scope.role === "none") deny("Ver quiénes deben es para maestros y el administrador.");
    const ref = resolveAssistantCourseRef(courses, params && params.course);
    if (ref.kind === "notfound") return { answer: "No encontré el curso \"" + ref.ref + "\" en el portal. Revisa el nombre.", action: { kind: "debtors", debtors: [], totalOwed: 0, count: 0 } };
    if (ref.kind === "ambiguous") return { answer: "Hay varios cursos que se llaman parecido (" + ref.names.join(", ") + "). Dime cuál de ellos.", action: { kind: "debtors", debtors: [], totalOwed: 0, count: 0 } };
    const resolved = assistantCourseIdsForRef(scope, ref);
    let courseIds = resolved.courseIds;
    // (v42.21) "mis cursos" se filtra también por clase: un curso
    // puede tener varias clases de maestros distintos (por ejemplo
    // Administrativo: miércoles del admin y viernes de Claudia).
    const classIds = assistantClassIdsForRef(scope, ref);
    let scopeLabel = "";
    if (ref.kind === "course") scopeLabel = " en " + ref.course.name;
    else if (ref.kind === "mine" && courseIds) {
      scopeLabel = " en tus cursos (" + assistantCourseNames(courses, courseIds).join(", ") + ")";
      if (classIds) {
        const byClass = assistantClassScopeLabel(courses, await loadAssistantClasses(), classIds);
        if (byClass) scopeLabel = " en " + byClass;
      }
    }
    if (scope.role === "teacher" && courseIds) {
      courseIds = courseIds.filter(cid => (scope.courseIds || []).includes(cid));
      if (!courseIds.length) deny("Ese curso no es tuyo.");
    }
    let week = null;
    if (params && params.week != null) {
      const w = parseInt(params.week, 10);
      if (!Number.isInteger(w) || w < 1) return { answer: "La semana debe ser un número (por ejemplo 9).", action: { kind: "debtors", debtors: [], totalOwed: 0, count: 0 } };
      week = w;
    }
    const res = await loadAssistantDebtors(scope, courses, { courseIds, week, classIds });
    if (!res.count) {
      const when = week ? " la semana " + week : "";
      return { answer: "Nadie debe" + scopeLabel + when + " hasta hoy." + (resolved.fellBack ? " (No tienes cursos registrados como maestro, así que te muestro todos.)" : ""), action: { kind: "debtors", debtors: [], totalOwed: 0, count: 0 } };
    }
    // El texto es solo el resumen: la lista con nombres la pinta el
    // portal con los datos de `action` (nunca en el texto, para no
    // duplicarla).
    const answer = "Deben " + res.count + (res.count === 1 ? " alumno" : " alumnos") + " ($" + res.totalOwed + " en total)" + scopeLabel + "." + (resolved.fellBack ? " (No tienes cursos registrados como maestro, así que te muestro todos.)" : "");
    return { answer, action: { kind: "debtors", debtors: res.debtors, totalOwed: res.totalOwed, count: res.count } };
  }

  if (name === "my_debt") {
    if (scope.role !== "student") return { answer: "No tienes inscripciones como alumno en el portal.", action: { kind: "my_debt", enrollments: [] } };
    const list = await loadAssistantOwnDebt(scope, courses);
    const owing = list.filter(e => e.missingWeeks.length);
    if (!owing.length) return { answer: "Vas al corriente: no debes ninguna semana hasta hoy.", action: { kind: "my_debt", enrollments: list } };
    const lines = owing.map(e => e.courseName + ": semanas " + e.missingWeeks.join(", ") + " ($" + e.amount + ")");
    return { answer: "Debes: " + lines.join("; ") + ".", action: { kind: "my_debt", enrollments: list } };
  }

  if (name === "count_students") {
    if (scope.role === "student" || scope.role === "none") deny("Contar alumnos es para maestros y el administrador.");
    const ref = resolveAssistantCourseRef(courses, params && params.course);
    if (ref.kind === "notfound") return { answer: "No encontré el curso \"" + ref.ref + "\" en el portal. Revisa el nombre.", action: { kind: "counts", courses: [] } };
    if (ref.kind === "ambiguous") return { answer: "Hay varios cursos que se llaman parecido (" + ref.names.join(", ") + "). Dime cuál de ellos.", action: { kind: "counts", courses: [] } };
    const resolved = assistantCourseIdsForRef(scope, ref);
    let courseIds = resolved.courseIds;
    // (v42.21) "mis cursos" se filtra también por clase (ver list_debtors).
    const classIds = assistantClassIdsForRef(scope, ref);
    const classesForLabel = classIds ? await loadAssistantClasses() : [];
    if (scope.role === "teacher" && courseIds) {
      courseIds = courseIds.filter(cid => (scope.courseIds || []).includes(cid));
      if (!courseIds.length) deny("Ese curso no es tuyo.");
    }
    const students = await loadAssistantVisibleStudents(scope, courses);
    const byCourse = {};
    students.forEach(st => {
      if (courseIds && !courseIds.includes(st.courseId)) return;
      if (classIds && !assistantStudentInClasses(st, classIds, classesForLabel)) return;
      if (scope.role === "teacher" && !(scope.courseIds || []).includes(st.courseId)) return;
      byCourse[st.courseId] = byCourse[st.courseId] || { courseId: st.courseId, courseName: st.courseName, activeStudents: 0 };
      byCourse[st.courseId].activeStudents++;
    });
    const list = Object.values(byCourse).sort((a, b) => a.courseName.localeCompare(b.courseName, "es"));
    const byClassLabel = classIds ? assistantClassScopeLabel(courses, classesForLabel, classIds) : "";
    const scopeLabel = ref.kind === "course" ? " en " + ref.course.name
      : (ref.kind === "mine" && courseIds ? (byClassLabel ? " en " + byClassLabel : " en tus cursos (" + assistantCourseNames(courses, courseIds).join(", ") + ")") : "");
    if (!list.length) return { answer: "No hay alumnos activos" + scopeLabel + "." + (resolved.fellBack ? " (No tienes cursos registrados como maestro, así que te muestro todos.)" : ""), action: { kind: "counts", courses: [] } };
    const total = list.reduce((s, c) => s + c.activeStudents, 0);
    const breakdown = list.map(c => c.courseName + " (" + c.activeStudents + ")").join(", ");
    const answer = ref.kind === "course"
      ? "Hay " + total + (total === 1 ? " alumno activo" : " alumnos activos") + " en " + ref.course.name + "."
      : (ref.kind === "mine" && courseIds
        ? "Hay " + total + (total === 1 ? " alumno activo" : " alumnos activos") + scopeLabel + ": " + breakdown + "."
        : "Hay " + total + (total === 1 ? " alumno activo" : " alumnos activos") + " en total: " + breakdown + ".")
      + (resolved.fellBack ? " (No tienes cursos registrados como maestro, así que te muestro todos.)" : "");
    return { answer, action: { kind: "counts", courses: list } };
  }

  if (name === "course_week") {
    // Qué tema toca esta semana (o una semana dada) — v42.19. Sin
    // curso pedido: todos los cursos del alcance (maestra: sus cursos;
    // alumno: sus inscripciones; admin/gestora: todos). Con
    // "mis cursos" (v42.20): solo los cursos propios de quien
    // pregunta. El alumno solo ve su semana actual y las pasadas desde
    // que entró (lo hace cumplir loadAssistantCourseWeek); la maestra,
    // cualquier semana.
    const ref = resolveAssistantCourseRef(courses, params && params.course);
    if (ref.kind === "notfound") return { answer: "No encontré el curso \"" + ref.ref + "\" en el portal. Revisa el nombre.", action: { kind: "course_week", courses: [] } };
    if (ref.kind === "ambiguous") return { answer: "Hay varios cursos que se llaman parecido (" + ref.names.join(", ") + "). Dime cuál de ellos.", action: { kind: "course_week", courses: [] } };
    let targets = [];
    const targetCourse = ref.kind === "course" ? ref.course : null;
    if (scope.role === "teacher" && targetCourse && !(scope.courseIds || []).includes(targetCourse.id)) deny("Ese curso no es tuyo.");
    if (targetCourse) {
      targets = [targetCourse];
    } else if (ref.kind === "mine") {
      const resolved = assistantCourseIdsForRef(scope, ref);
      targets = resolved.courseIds ? courses.filter(c => resolved.courseIds.includes(c.id)) : courses.slice();
    } else if (scope.role === "teacher") {
      targets = courses.filter(c => (scope.courseIds || []).includes(c.id));
    } else if (scope.role === "student") {
      const ids = [...new Set((scope.enrollments || []).map(e => e.courseId).filter(Boolean))];
      targets = courses.filter(c => ids.includes(c.id));
    } else if (scope.role === "admin" || scope.role === "manager") {
      targets = courses.slice();
    } else {
      deny("Primero vincúlate a un curso en el portal.");
    }
    if (!targets.length) return { answer: "No tienes cursos para consultar.", action: { kind: "course_week", courses: [] } };
    let weekOpt = null;
    if (params && params.week != null) {
      const w = parseInt(params.week, 10);
      if (!Number.isInteger(w) || w < 1) return { answer: "La semana debe ser un número (por ejemplo 10).", action: { kind: "course_week", courses: [] } };
      weekOpt = w;
    }
    const classes = await loadAssistantClasses();
    const results = [];
    for (const course of targets.slice(0, 6)) {
      let enrollment = null;
      if (scope.role === "student") enrollment = (scope.enrollments || []).find(e => e.courseId === course.id) || null;
      const info = await loadAssistantCourseWeek(course, classes, weekOpt, { enrollment, teacherId: scope.role === "teacher" ? uid : null });
      results.push(info);
    }
    const lines = [];
    for (const r of results) {
      if (r.denied) { lines.push(r.denied); continue; }
      lines.push(r.courseName + " — semana " + r.week + " de " + r.totalWeeks + (r.module ? " (" + r.module + ")" : "") + ": " + r.topics.join("; "));
    }
    return { answer: lines.join(" "), action: { kind: "course_week", courses: results } };
  }

  if (name === "next_class") {
    // Cuándo es la próxima clase — v42.19. Sin curso pedido: la
    // próxima de cada curso del alcance. El alumno ve su propia clase;
    // la maestra, solo las suyas; admin/gestora, todas. Con
    // "mis cursos" (v42.20): solo las clases de sus propios cursos.
    if (scope.role === "none") deny("Primero vincúlate a un curso en el portal.");
    const ref = resolveAssistantCourseRef(courses, params && params.course);
    if (ref.kind === "notfound") return { answer: "No encontré el curso \"" + ref.ref + "\" en el portal. Revisa el nombre.", action: { kind: "next_class", classes: [] } };
    if (ref.kind === "ambiguous") return { answer: "Hay varios cursos que se llaman parecido (" + ref.names.join(", ") + "). Dime cuál de ellos.", action: { kind: "next_class", classes: [] } };
    let courseIds = [];
    const targetCourse = ref.kind === "course" ? ref.course : null;
    if (scope.role === "teacher" && targetCourse && !(scope.courseIds || []).includes(targetCourse.id)) deny("Ese curso no es tuyo.");
    if (targetCourse) {
      courseIds = [targetCourse.id];
    } else if (ref.kind === "mine") {
      const resolved = assistantCourseIdsForRef(scope, ref);
      courseIds = resolved.courseIds ? resolved.courseIds.slice() : courses.map(c => c.id);
    } else if (scope.role === "teacher") {
      courseIds = (scope.courseIds || []).slice();
    } else if (scope.role === "student") {
      courseIds = [...new Set((scope.enrollments || []).map(e => e.courseId).filter(Boolean))];
    } else {
      courseIds = courses.map(c => c.id);
    }
    if (!courseIds.length) return { answer: "No tienes cursos para consultar.", action: { kind: "next_class", classes: [] } };
    let classes = await loadAssistantClasses();
    if (scope.role === "teacher") classes = classes.filter(c => c.teacherId === uid);
    // (v42.21) Con "mis cursos", solo las clases propias de quien
    // pregunta (el admin también: sin esto, Administrativo traía la
    // clase del viernes de Claudia además de la del miércoles).
    if (ref.kind === "mine" && scope.ownClassIds && scope.ownClassIds.length) {
      classes = classes.filter(c => scope.ownClassIds.includes(c.id));
    }
    const ownClassByCourse = {};
    if (scope.role === "student") {
      for (const enr of (scope.enrollments || [])) {
        if (!enr.courseId) continue;
        let cl = null;
        if (enr.classId) cl = classes.find(c => c.id === String(enr.classId)) || null;
        if (!cl) cl = assistantDefaultClass(classes, enr.courseId, enr.teacherId || null);
        if (cl) ownClassByCourse[enr.courseId] = cl;
      }
    }
    const next = await loadAssistantNextClass(courses, classes, courseIds, ownClassByCourse);
    if (!next.length) {
      return { answer: "No encontré horarios de clase registrados para " + (targetCourse ? targetCourse.name : "tus cursos") + ".", action: { kind: "next_class", classes: [] } };
    }
    const who = scope.role === "student" ? "Tu próxima clase" : "La próxima clase";
    const lines = next.map(n => who + " de " + n.courseName + " es el " + formatClassDateEs(n.instant, n.timezone, n.startTime) + " (" + classZoneShortName(n.timezone) + ")");
    return { answer: lines.join(" "), action: { kind: "next_class", classes: next } };
  }

  if (name === "list_current") {
    // Quiénes van al corriente — v42.19: sin semanas por pagar hasta
    // hoy (misma cuenta que list_debtors). Solo maestros y admin.
    if (scope.role === "student" || scope.role === "none") deny("Ver quiénes van al corriente es para maestros y el administrador.");
    const ref = resolveAssistantCourseRef(courses, params && params.course);
    if (ref.kind === "notfound") return { answer: "No encontré el curso \"" + ref.ref + "\" en el portal. Revisa el nombre.", action: { kind: "current", students: [], count: 0 } };
    if (ref.kind === "ambiguous") return { answer: "Hay varios cursos que se llaman parecido (" + ref.names.join(", ") + "). Dime cuál de ellos.", action: { kind: "current", students: [], count: 0 } };
    const resolved = assistantCourseIdsForRef(scope, ref);
    let courseIds = resolved.courseIds;
    // (v42.21) "mis cursos" se filtra también por clase (ver list_debtors).
    const classIds = assistantClassIdsForRef(scope, ref);
    let scopeLabel = "";
    if (ref.kind === "course") scopeLabel = " en " + ref.course.name;
    else if (ref.kind === "mine" && courseIds) {
      scopeLabel = " en tus cursos (" + assistantCourseNames(courses, courseIds).join(", ") + ")";
      if (classIds) {
        const byClass = assistantClassScopeLabel(courses, await loadAssistantClasses(), classIds);
        if (byClass) scopeLabel = " en " + byClass;
      }
    }
    if (scope.role === "teacher" && courseIds) {
      courseIds = courseIds.filter(cid => (scope.courseIds || []).includes(cid));
      if (!courseIds.length) deny("Ese curso no es tuyo.");
    }
    const res = await loadAssistantCurrent(scope, courses, { courseIds, classIds });
    if (!res.count) {
      return { answer: "Nadie va al corriente" + scopeLabel + " hasta hoy." + (resolved.fellBack ? " (No tienes cursos registrados como maestro, así que te muestro todos.)" : ""), action: { kind: "current", students: [], count: 0 } };
    }
    const names = res.students.slice(0, 10).map(s => s.name);
    let answer = "Van al corriente " + res.count + (res.count === 1 ? " alumno" : " alumnos") + scopeLabel + ": " + names.join(", ");
    if (res.count > 10) answer += " (y " + (res.count - 10) + " más)";
    answer += "." + (resolved.fellBack ? " (No tienes cursos registrados como maestro, así que te muestro todos.)" : "");
    return { answer, action: { kind: "current", students: res.students, count: res.count } };
  }

  if (name === "subject_grades") {
    // Calificación de la materia (v42.52): alumno = solo las suyas
    // publicadas; maestra = solo sus grupos; admin/gestora = todo.
    if (scope.role === "none") deny("Primero vincúlate a un curso en el portal.");
    const ref = resolveAssistantCourseRef(courses, params && params.course);
    if (ref.kind === "notfound") return { answer: "No encontré el curso \"" + ref.ref + "\" en el portal. Revisa el nombre.", action: { kind: "subject_grades", groups: [] } };
    if (ref.kind === "ambiguous") return { answer: "Hay varios cursos que se llaman parecido (" + ref.names.join(", ") + "). Dime cuál de ellos.", action: { kind: "subject_grades", groups: [] } };
    const resolved = assistantCourseIdsForRef(scope, ref);
    let courseIds = resolved.courseIds;
    if (scope.role === "teacher" && courseIds) {
      courseIds = courseIds.filter(cid => (scope.courseIds || []).includes(cid));
      if (!courseIds.length) deny("Ese curso no es tuyo.");
    }
    if (scope.role === "teacher" && !courseIds) courseIds = (scope.courseIds || []).slice();
    const groups = await loadAssistantSubjectGrades(scope, courses, courseIds);
    return { answer: assistantSubjectGradesAnswer(scope.role, groups), action: { kind: "subject_grades", groups } };
  }

  if (name === "draft_notice") {
    if (scope.role === "student" || scope.role === "none") deny("Preparar avisos es para maestros y el administrador.");
    // kind "general": aviso para todo un curso con lo que dicta el
    // maestro (v42.19). Sin kind (o "debtors"): aviso a los que deben.
    const kind = (params && params.kind === "general") ? "general" : "debtors";
    let courseIds = [];
    // (v42.21) Filtro por clase cuando se pide "mis cursos": el
    // borrador solo cubre las clases propias de quien pregunta.
    let classIds = null;
    const asked = params && Array.isArray(params.courses) ? params.courses : [];
    if (asked.length) {
      for (const ref of asked) {
        const r = resolveAssistantCourseRef(courses, ref);
        if (r.kind === "notfound") return { answer: "No encontré el curso \"" + r.ref + "\" en el portal. Revisa el nombre.", action: null };
        if (r.kind === "ambiguous") return { answer: "Hay varios cursos que se llaman parecido (" + r.names.join(", ") + "). Dime cuál de ellos.", action: null };
        // "all" → todos los cursos; "mis cursos" (v42.20) → solo los
        // propios de quien pregunta (si no tiene, todos, como antes).
        const ids = r.kind === "all" ? courses.map(c => c.id)
          : r.kind === "mine" ? (assistantCourseIdsForRef(scope, r).courseIds || courses.map(c => c.id))
          : [r.course.id];
        if (r.kind === "mine") {
          const mineClasses = assistantClassIdsForRef(scope, r);
          if (mineClasses) {
            classIds = classIds || [];
            for (const clid of mineClasses) if (!classIds.includes(clid)) classIds.push(clid);
          }
        }
        for (const cid of ids) if (!courseIds.includes(cid)) courseIds.push(cid);
      }
    } else {
      courseIds = scope.role === "teacher" ? (scope.courseIds || []).slice() : courses.map(c => c.id);
    }
    if (scope.role === "teacher") {
      courseIds = courseIds.filter(cid => (scope.courseIds || []).includes(cid));
    }
    if (!courseIds.length) return { answer: "No hay cursos para avisar.", action: null };
    const courseNames = courseIds.map(cid => (courseById[cid] && courseById[cid].name) || "Curso");
    // (v42.21) Texto del alcance por clase para la respuesta. OJO: la
    // entrega del aviso sigue siendo por curso (así publica el portal:
    // un aviso por curso), así que un aviso general a "Administrativo"
    // lo ven las dos clases; lo que sí va por clase es el conteo de
    // deudores y el registro del borrador (classIds).
    const classesForLabel = classIds ? await loadAssistantClasses() : [];
    const scopeParts = classIds ? assistantClassLabelParts(courses, classesForLabel, classIds) : [];
    const scopeText = scopeParts.length ? ("tus clases (" + scopeParts.join(", ") + ")") : courseNames.join(", ");
    if (kind === "general") {
      const note = (params && typeof params.note === "string" ? params.note.trim() : "");
      if (!note) return { answer: "Dime qué les quieres avisar a " + scopeText + " y te preparo el aviso.", action: null };
      // Redactar con Groq (segunda llamada: por eso la acción cuesta 2
      // unidades). Si el modelo no devuelve un JSON válido, se usa el
      // texto dictado como texto seguro (nunca se bloquea el flujo).
      const drafted = await draftNoticeTextWithGroq(uid, today, buildGeneralNoticePrompt, { courseNames, note }, { title: "Aviso", text: note.slice(0, 600) });
      const draftId = await saveAssistantNoticeDraft(uid, scope, { kind, title: drafted.title, text: drafted.text, courseIds, courseNames, classIds: classIds || [], debtorCount: 0 });
      const answer = "Te preparé este aviso para " + scopeText + ". Revísalo y confirma si lo publico:\n\"" + drafted.title + "\" — " + drafted.text;
      return {
        answer,
        action: {
          kind: "draft_notice",
          needsConfirmation: true,
          draftId,
          draft: { title: drafted.title, text: drafted.text, courseNames, classIds: classIds || [], noticeKind: "general" },
        },
      };
    }
    const debtors = await loadAssistantDebtors(scope, courses, { classIds });
    const inScope = debtors.debtors.filter(d => courseIds.includes(d.courseId));
    const debtorCount = new Set(inScope.map(d => d.studentId)).size;
    if (!debtorCount) return { answer: "Nadie debe en " + scopeText + " hasta hoy, así que no hace falta el aviso.", action: null };
    // Redactar con Groq (segunda llamada: por eso la acción cuesta 2
    // unidades). Si el modelo no devuelve un JSON válido, se usa el
    // texto seguro de abajo (nunca se bloquea el flujo por formato).
    const drafted = await draftNoticeTextWithGroq(uid, today, buildNoticeDraftPrompt, { courseNames, debtorCount, note: params && params.note }, {
      title: "Aviso de colegiatura",
      text: "Recuerda que tu colegiatura es de $90 por clase en 2026 y $100 desde enero de 2027. Si debes alguna semana, paga por transferencia y sube tu comprobante en Mis pagos; si ya pagaste, ignora este aviso.",
    });
    const draftId = await saveAssistantNoticeDraft(uid, scope, { kind, title: drafted.title, text: drafted.text, courseIds, courseNames, classIds: classIds || [], debtorCount });
    const answer = "Te preparé este aviso para " + scopeText + " (" + debtorCount + (debtorCount === 1 ? " alumno debe" : " alumnos deben") + "). Revísalo y confirma si lo publico:\n\"" + drafted.title + "\" — " + drafted.text;
    return {
      answer,
      action: {
        kind: "draft_notice",
        needsConfirmation: true,
        draftId,
        draft: { title: drafted.title, text: drafted.text, courseNames, classIds: classIds || [], debtorCount },
      },
    };
  }

  throw new functions.https.HttpsError("invalid-argument", "Esa acción no existe.");
}

// Publica un borrador de aviso del asistente (fase 2): la ÚNICA
// escritura del asistente, y solo con la confirmación explícita del
// usuario (el portal muestra el borrador y el usuario pulsa "Publicar
// aviso"). Crea UNA copia por curso con la misma forma que publica el
// portal (publishMultiCourseAnnouncement): mismo groupId, firmada por
// la maestra de cada curso. El borrador queda marcado como publicado
// (no se borra: queda como registro). Sin cuota: la acción ya pagó sus
// 2 unidades al crearse el borrador.
exports.assistantConfirmAction = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const draftId = data && typeof data.draftId === "string" ? data.draftId.trim() : "";
  if (!draftId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta el borrador del aviso.");
  }
  const uid = context.auth.uid;
  const draftSnap = await db.collection("assistantDrafts").doc(draftId).get();
  if (!draftSnap.exists) {
    throw new functions.https.HttpsError("failed-precondition", "Ese borrador ya no existe.");
  }
  const draft = draftSnap.data() || {};
  if (draft.uid !== uid) {
    throw new functions.https.HttpsError("permission-denied", "Ese borrador no es tuyo.");
  }
  if (draft.status !== "pending") {
    throw new functions.https.HttpsError("failed-precondition", "Ese borrador ya se publicó o caducó.");
  }
  if (typeof draft.expiresAt === "number" && draft.expiresAt < Date.now()) {
    throw new functions.https.HttpsError("failed-precondition", "Ese borrador caducó (24 horas). Pide otro aviso.");
  }
  const courseIds = Array.isArray(draft.courseIds) ? draft.courseIds.filter(Boolean) : [];
  if (!courseIds.length || !draft.title || !draft.text) {
    throw new functions.https.HttpsError("failed-precondition", "Ese borrador está incompleto.");
  }
  // El alcance se vuelve a comprobar al confirmar: si la maestra ya no
  // imparte uno de esos cursos, no se publica ahí.
  const scope = await getAssistantScope(uid);
  if (scope.role === "student" || scope.role === "none") {
    throw new functions.https.HttpsError("permission-denied", "Publicar avisos es para maestros y el administrador.");
  }
  if (scope.role === "teacher") {
    const allowed = courseIds.filter(cid => (scope.courseIds || []).includes(cid));
    if (!allowed.length) {
      throw new functions.https.HttpsError("permission-denied", "Ya no impartes esos cursos.");
    }
    if (allowed.length !== courseIds.length) {
      throw new functions.https.HttpsError("failed-precondition", "Algunos cursos del borrador ya no son tuyos. Pide otro aviso.");
    }
  }
  // (v42.21) Si el borrador se hizo para "mis cursos", las clases
  // siguen siendo del que confirma; si ya no lo son, no se publica.
  const draftClassIds = Array.isArray(draft.classIds) ? draft.classIds.filter(Boolean) : [];
  if (draftClassIds.length && draftClassIds.some(cid => !(scope.ownClassIds || []).includes(cid))) {
    throw new functions.https.HttpsError("failed-precondition", "Algunas clases del borrador ya no son tuyas. Pide otro aviso.");
  }
  const groupId = db.collection("announcements").doc().id;
  const signers = Array.isArray(draft.signers) ? draft.signers : [];
  let count = 0;
  for (const cid of courseIds) {
    const signer = signers.find(s => s.courseId === cid) || { teacherId: uid, teacherName: "Administrador" };
    await db.collection("announcements").add({
      courseId: cid,
      teacherId: signer.teacherId,
      teacherName: signer.teacherName,
      title: draft.title,
      text: draft.text,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      active: true,
      groupId,
      courseCount: courseIds.length,
    });
    count++;
  }
  await db.collection("assistantDrafts").doc(draftId).set({
    status: "published",
    groupId,
    publishedAt: admin.firestore.FieldValue.serverTimestamp(),
  }, { merge: true });
  return { ok: true, groupId, count, courseNames: draft.courseNames || [] };
});

// Redacta el borrador de respuesta a una pregunta de alumno (v42.19):
// la maestra pulsa "Sugerir respuesta" en Mis alumnos y el asistente
// redacta un borrador con la guía; el borrador vuelve al cliente y
// cae en el cuadro de respuesta para que la maestra lo revise, lo
// edite y lo publique ella misma con el botón Responder. El asistente
// NUNCA publica la respuesta solo: esta callable no escribe en
// `questions` ni en ningún otro lado. Cuesta 1 unidad del tope (una
// sola llamada a Groq); si Groq da 429, se devuelve la unidad.
exports.suggestQuestionAnswer = functions.runWith({ secrets: ["GROQ_API_KEY"] }).https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const questionId = data && typeof data.questionId === "string" ? data.questionId.trim() : "";
  if (!questionId) {
    throw new functions.https.HttpsError("invalid-argument", "Falta la pregunta.");
  }
  const uid = context.auth.uid;
  const qSnap = await db.collection("questions").doc(questionId).get();
  if (!qSnap.exists) {
    throw new functions.https.HttpsError("not-found", "Esa pregunta ya no existe.");
  }
  const q = qSnap.data() || {};
  // Alcance: admin, gestora, o la maestra de esa pregunta. El alumno
  // no puede pedir borradores de respuestas (ni las suyas).
  const scope = await getAssistantScope(uid);
  if (scope.role === "student" || scope.role === "none") {
    throw new functions.https.HttpsError("permission-denied", "Solo el maestro del alumno puede pedir una respuesta sugerida.");
  }
  if (scope.role === "teacher" && q.teacherId !== uid) {
    throw new functions.https.HttpsError("permission-denied", "Esa pregunta no es de tus alumnos.");
  }
  if (q.status === "respondida") {
    throw new functions.https.HttpsError("failed-precondition", "Esa pregunta ya tiene respuesta.");
  }
  const text = typeof q.text === "string" ? q.text.trim() : "";
  if (!text) {
    throw new functions.https.HttpsError("failed-precondition", "La pregunta no tiene texto.");
  }
  let courseName = "";
  try {
    const csnap = await db.collection("courses").doc(q.courseId || "").get();
    if (csnap.exists) courseName = (csnap.data() || {}).name || "";
  } catch (e) { /* sin nombre del curso se redacta igual */ }
  const today = paymentDayYMDChihuahua(Date.now());
  if (!(process.env.GROQ_API_KEY || "").trim()) {
    console.error("[suggestQuestionAnswer] Falta el secreto GROQ_API_KEY.");
    throw new functions.https.HttpsError("failed-precondition", "El asistente aún no tiene su llave configurada. Avísale al administrador.");
  }
  let reserved;
  try {
    reserved = await reserveAssistantQuota(uid, today, 1);
  } catch (e) {
    throw e;
  }
  let draft = "";
  try {
    draft = await askGroq(buildQuestionAnswerPrompt({ question: text, studentName: q.studentName, courseName }));
  } catch (e) {
    if (e && e.code === "groq-rate-limit") {
      await refundAssistantQuota(uid, today, 1);
      throw new functions.https.HttpsError("resource-exhausted", "El asistente está ocupado en este momento. Inténtalo de nuevo en un momento.");
    }
    if (e && e.code === "groq-no-key") {
      console.error("[suggestQuestionAnswer] Falta el secreto GROQ_API_KEY.");
      throw new functions.https.HttpsError("failed-precondition", "El asistente aún no tiene su llave configurada. Avísale al administrador.");
    }
    console.error("[suggestQuestionAnswer] Groq falló: " + ((e && e.message) || e));
    throw new functions.https.HttpsError("internal", "No se pudo redactar la respuesta ahora. Inténtalo de nuevo en un rato.");
  }
  draft = String(draft || "").trim().replace(/^["“]+|["”]+$/g, "").trim().slice(0, 600);
  if (!draft) {
    throw new functions.https.HttpsError("internal", "No se pudo redactar la respuesta ahora. Inténtalo de nuevo en un rato.");
  }
  return { ok: true, draft, remaining: assistantRemaining(reserved.usedToday, reserved.globalUsedToday), questionId };
});

exports.askPortalAssistant = functions.runWith({ secrets: ["GROQ_API_KEY"] }).https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión en el portal primero.");
  }
  const question = data && typeof data.question === "string" ? data.question.trim() : "";
  if (!question) {
    throw new functions.https.HttpsError("invalid-argument", "Escribe tu pregunta.");
  }
  if (question.length > ASSISTANT_MAX_QUESTION_CHARS) {
    throw new functions.https.HttpsError("invalid-argument", "La pregunta es muy larga (máximo 500 caracteres).");
  }
  const uid = context.auth.uid;
  // Abierto para todos (1 dic 2026, v42.12): cualquier usuario con
  // sesión puede preguntar (administrador, gestora, maestra o alumno).
  // Lo que cada quien puede HACER sigue limitado por su alcance
  // (getAssistantScope): el alumno solo ve su propia deuda y la
  // maestra solo sus cursos; ver quiénes deben y publicar avisos
  // siguen siendo solo para maestros y el administrador.
  const today = paymentDayYMDChihuahua(Date.now());
  // Sin la llave no tiene caso gastar el cupo del día: se revisa antes
  // de reservar nada (askGroq también lo revisa, como respaldo).
  if (!(process.env.GROQ_API_KEY || "").trim()) {
    console.error("[askPortalAssistant] Falta el secreto GROQ_API_KEY.");
    throw new functions.https.HttpsError("failed-precondition", "El asistente aún no tiene su llave configurada. Avísale al administrador.");
  }
  // Tope en UNIDADES por día entre TODOS los usuarios
  // (assistantUsage/global-YYYY-MM-DD, $0 con Groq gratis: 200,000
  // tokens/día); el límite de 30/día por usuario queda como respaldo.
  // Con Admin SDK no pasa por las reglas de Firestore, así que no hay
  // que tocar firestore.rules. El contador es por fecha
  // (America/Chihuahua): al cambiar el día se reinicia solo. Una
  // pregunta normal reserva 1 unidad; si resulta ser una ACCIÓN, se
  // reserva la segunda unidad antes de ejecutarla.
  let reserved = await reserveAssistantQuota(uid, today, 1);
  let usedToday = reserved.usedToday;
  let globalUsedToday = reserved.globalUsedToday;
  // Memoria de la charla (v42.19): las últimas preguntas y respuestas
  // que manda el cliente; se limpian aquí (solo texto, tope de 6
  // intercambios) y van en el prompt para entender referencias como
  // "¿y de la semana 10?". No cuesta unidades extra: la pregunta con
  // memoria sigue costando 1 unidad; una acción, 2.
  const history = sanitizeAssistantHistory(data && data.history);
  // La lista de cursos va en el prompt para que el modelo no invente
  // nombres al pedir una acción (si no se puede cargar, el prompt va
  // sin ella y el servidor rechaza el curso que no encuentre).
  const courses = await loadAssistantCourses();
  // Alcance de quien pregunta (v42.20): se carga antes del prompt para
  // decirle al modelo quién pregunta y cuáles son SUS cursos. Si la
  // lectura falla, se sigue con alcance vacío (el prompt lo dice y las
  // acciones se niegan con su mensaje, sin romper la pregunta).
  let scope;
  try {
    scope = await getAssistantScope(uid);
  } catch (e) {
    console.error("[askPortalAssistant] No se pudo cargar el alcance: " + ((e && e.message) || e));
    scope = { role: "none", uid, ownCourseIds: [], ownClassIds: [], displayName: "" };
  }
  // (v42.21) Las clases propias van en el bloque QUIEN PREGUNTA para
  // que el modelo distinga, por ejemplo, el Administrativo del
  // miércoles del del viernes. Lectura defensiva: sin clases, igual
  // que antes.
  let ownClassLabels = [];
  try {
    const allClasses = await loadAssistantClasses();
    ownClassLabels = assistantClassLabelParts(courses, allClasses, scope.ownClassIds || []);
  } catch (e) { ownClassLabels = []; }
  const who = {
    role: scope.role,
    displayName: scope.displayName || "",
    ownCourseNames: assistantCourseNames(courses, scope.ownCourseIds || []),
    ownClassLabels,
  };
  let answer = "";
  try {
    answer = await askGroq(buildAssistantPrompt(question, courses, history, who));
  } catch (e) {
    if (e && e.code === "groq-rate-limit") {
      // 429: Groq llegó a su límite por minuto (8,000 tokens/min): se
      // devuelve el cupo del día y se le dice que intente en un momento.
      await refundAssistantQuota(uid, today, 1);
      throw new functions.https.HttpsError("resource-exhausted", "El asistente está ocupado en este momento. Inténtalo de nuevo en un momento.");
    }
    if (e && e.code === "groq-no-key") {
      console.error("[askPortalAssistant] Falta el secreto GROQ_API_KEY.");
      throw new functions.https.HttpsError("failed-precondition", "El asistente aún no tiene su llave configurada. Avísale al administrador.");
    }
    console.error("[askPortalAssistant] Groq falló: " + ((e && e.message) || e));
    throw new functions.https.HttpsError("internal", "No se pudo responder ahora. Inténtalo de nuevo en un rato.");
  }
  if (!answer) {
    throw new functions.https.HttpsError("internal", "No se pudo responder ahora. Inténtalo de nuevo en un rato.");
  }
  // Fase 2: si el modelo pidió una ACCIÓN (JSON), se ejecuta con los
  // permisos de quien pregunta. La acción cuesta 1 unidad extra (2 en
  // total): se reserva antes de ejecutarla; si ya no hay cupo, se avisa
  // y la unidad de la pregunta queda consumida (la pregunta sí se hizo).
  const actionReq = extractAssistantAction(answer);
  if (actionReq) {
    try {
      reserved = await reserveAssistantQuota(uid, today, ASSISTANT_ACTION_COST - 1);
    } catch (e) {
      if (e && e.code === "resource-exhausted") {
        throw new functions.https.HttpsError("resource-exhausted", "Ya no te queda cupo para hacer esa acción hoy (cada acción cuenta como 2). Inténtalo mañana.");
      }
      throw e;
    }
    usedToday = reserved.usedToday;
    globalUsedToday = reserved.globalUsedToday;
    const result = await runAssistantAction(uid, scope, actionReq, actionReq, today);
    return { ok: true, answer: result.answer, remaining: assistantRemaining(usedToday, globalUsedToday), action: result.action || null };
  }
  // v42.20, red de seguridad: el modelo contestó "No lo sé" pero la
  // pregunta pide claramente una acción (por ejemplo "¿Cuál es mi
  // próxima clase?"): se ejecuta la acción detectada en vez de
  // devolver el "No lo sé". Cuesta la unidad extra igual que una
  // acción normal; si ya no hay cupo, se devuelve el "No lo sé".
  if (String(answer || "").trim().startsWith("No lo sé con la información del portal")) {
    const intent = detectAssistantIntent(question, courses);
    if (intent) {
      console.log("[askPortalAssistant] Red de seguridad v42.20: \"" + question.slice(0, 80) + "\" -> " + intent.action);
      try {
        reserved = await reserveAssistantQuota(uid, today, ASSISTANT_ACTION_COST - 1);
      } catch (e) {
        if (e && e.code === "resource-exhausted") {
          return { ok: true, answer, remaining: assistantRemaining(usedToday, globalUsedToday) };
        }
        throw e;
      }
      usedToday = reserved.usedToday;
      globalUsedToday = reserved.globalUsedToday;
      const fallbackReq = { action: intent.action, ...(intent.params || {}) };
      const result = await runAssistantAction(uid, scope, fallbackReq, fallbackReq, today);
      return { ok: true, answer: result.answer, remaining: assistantRemaining(usedToday, globalUsedToday), action: result.action || null };
    }
  }
  return { ok: true, answer, remaining: assistantRemaining(usedToday, globalUsedToday) };
});

// ---------- Notificaciones push (PWA, v42.8) ----------
// La app instalable del portal (manifest + service worker en la raíz
// del repo) recibe avisos en el teléfono con Firebase Cloud Messaging
// (FCM), gratis y sin cuota para este volumen. El teléfono se registra
// solo cuando el usuario ACEPTA el permiso en Mi cuenta (nunca al
// entrar): el token se guarda en fcmTokens/{uid}/tokens/{sha256(token)}
// (reglas: solo el dueño escribe; el servidor lee con Admin SDK).
// El texto de cada aviso es corto y no lleva datos sensibles (sin
// montos ni nombres de otros alumnos). Un fallo de envío NUNCA bloquea
// el flujo que lo disparó (pago, aviso): solo queda en el log.
// Limpieza: los tokens que FCM rechaza como inválidos o no registrados
// se borran solos para no seguir intentándolo.
// iPhone: la push web solo funciona si la app está instalada en inicio
// y el iOS es 16.4 o más; en Android funciona desde Chrome con el
// permiso. Eso se explica en Mi cuenta y en la novedad, no aquí.
// La llave VAPID (pública, se genera en la consola de Firebase:
// Cloud Messaging > Certificados de inserción web) va en la constante
// FCM_VAPID_KEY de cada portal; sin ella el registro queda apagado.

// ID del documento de un token FCM: sha256 del token (el token crudo no
// sirve como ID: puede llevar caracteres no válidos). Función pura.
function fcmTokenDocId(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

// Tokens FCM registrados de unos uids: [{uid, token, tokenId}].
// Uids sin tokens devuelven lista vacía (sin error).
async function fetchFcmTokens(uids) {
  const out = [];
  const unique = [...new Set((uids || []).filter(Boolean))];
  for (const uid of unique) {
    try {
      const snap = await db.collection("fcmTokens").doc(uid).collection("tokens").get();
      snap.forEach(d => {
        const t = d.data() || {};
        if (t.token) out.push({ uid, token: t.token, tokenId: d.id });
      });
    } catch (e) {
      console.error("[push] No se pudieron leer los tokens de " + uid + ": " + ((e && e.message) || e));
    }
  }
  return out;
}

// Manda una push a los uids dados. Devuelve {sent, failed}. Los tokens
// inválidos o no registrados se borran de fcmTokens para no reintentar.
// Nunca lanza: un fallo de envío no debe romper el flujo que avisa.
async function sendPushToUids(uids, notification) {
  const title = (notification && notification.title) || "Portal Gecatech";
  const body = (notification && notification.body) || "";
  const url = (notification && notification.url) || "/maestros/";
  const tokens = await fetchFcmTokens(uids);
  if (!tokens.length) return { sent: 0, failed: 0 };
  let res;
  try {
    res = await admin.messaging().sendEachForMulticast({
      tokens: tokens.map(t => t.token),
      notification: { title, body },
      data: { url },
      webpush: { notification: { title, body, icon: "/icons/icon-192.png" } },
    });
  } catch (e) {
    console.error("[push] Falló el envío: " + ((e && e.message) || e));
    return { sent: 0, failed: tokens.length };
  }
  const responses = (res && res.responses) || [];
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < tokens.length; i++) {
    const r = responses[i];
    if (r && r.success) { sent++; continue; }
    failed++;
    const code = (r && r.error && r.error.code) || "";
    if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
      try {
        await db.collection("fcmTokens").doc(tokens[i].uid).collection("tokens").doc(tokens[i].tokenId).delete();
      } catch (e) { /* si no se puede borrar, se reintenta la próxima vez */ }
    } else {
      console.error("[push] No se pudo avisar a un teléfono (" + code + "): " + ((r && r.error && r.error.message) || ""));
    }
  }
  console.log("[push] Envío terminado: " + sent + " enviado(s), " + failed + " fallido(s), " + tokens.length + " teléfono(s).");
  return { sent, failed };
}

// Aviso a la maestra cuando un alumno sube un comprobante (se llama
// desde createStudentPayment, después de crear el pago). Nunca lanza.
async function sendReceiptPush(studentDoc) {
  const teacherUid = studentDoc && studentDoc.teacherId;
  if (!teacherUid) return;
  const name = (studentDoc && studentDoc.name) || "Un alumno";
  try {
    await sendPushToUids([teacherUid], {
      title: "Nuevo comprobante por revisar",
      body: name + " subió su comprobante.",
      url: "/maestros/",
    });
  } catch (e) {
    console.error("[push] No se pudo avisar del comprobante: " + ((e && e.message) || e));
  }
}

// Aviso a la maestra cuando un alumno sube un documento de inscripción
// (v42.40, espejo de sendReceiptPush). Un push por cada documento: el
// cuerpo lleva el nombre del alumno y el tipo de documento. Solo a la
// maestra del alumno (ni admin ni gestora). Nunca lanza.
async function sendDocumentPush(studentDoc, doc) {
  const teacherUid = studentDoc && studentDoc.teacherId;
  if (!teacherUid) return;
  const name = (studentDoc && studentDoc.name) || "Un alumno";
  const docType = (doc && (doc.type || doc.name)) || "un documento";
  try {
    await sendPushToUids([teacherUid], {
      title: "Nuevo documento por revisar",
      body: name + " subió su " + docType + ".",
      url: "/maestros/",
    });
  } catch (e) {
    console.error("[push] No se pudo avisar del documento: " + ((e && e.message) || e));
  }
}

// Compatibilidad de pruebas: algunos mocks de firebase-functions no
// traen el espacio `firestore` (los triggers de Firestore se prueban
// con el mock completo de test-push-notificaciones.js). En producción
// siempre existe, así que este relleno nunca se usa ahí: solo evita
// que el módulo falle al cargarse con un mock viejo.
if (functions.firestore == null) {
  functions.firestore = { document: () => ({ onCreate: (fn) => fn, onUpdate: (fn) => fn, onWrite: (fn) => fn }) };
}

// Pago confirmado o rechazado -> avisar al alumno. El cambio de estado
// lo hace la maestra desde "Comprobantes por revisar" (escritura
// directa en Firestore) o nace ya confirmado si es un pago manual, así
// que el aviso vive en un trigger onWrite sobre el pago: creación con
// status "confirmado" (manual) o cambio pendiente -> confirmado /
// rechazado. Cualquier otro cambio no avisa. Nunca lanza.
exports.onPaymentStatusChanged = functions.firestore.document("students/{studentId}/payments/{paymentId}").onWrite(async (change, context) => {
  const before = change.before && change.before.exists ? (change.before.data() || {}) : null;
  const after = change.after && change.after.exists ? (change.after.data() || {}) : null;
  if (!after) return null;
  const statusBefore = before ? before.status : null;
  const statusAfter = after.status;
  let title = "";
  let body = "";
  if (!before && statusAfter === "confirmado" && after.manual === true) {
    title = "Pago registrado";
    body = "Tu pago manual quedó registrado en el portal.";
  } else if (before && statusBefore === "pendiente" && statusAfter === "confirmado") {
    title = "Pago confirmado";
    body = "Tu pago quedó confirmado. ¡Gracias!";
  } else if (before && statusBefore === "pendiente" && statusAfter === "rechazado") {
    title = "Pago rechazado";
    body = "Tu comprobante fue rechazado. Revisa el motivo en Mis pagos.";
  } else {
    return null;
  }
  const studentAuthUid = after.studentAuthUid || "";
  let uid = studentAuthUid;
  if (!uid) {
    try {
      const stSnap = await db.collection("students").doc(context.params.studentId).get();
      uid = ((stSnap.exists && stSnap.data()) || {}).authUid || "";
    } catch (e) { /* sin uid no hay a quién avisar */ }
  }
  if (!uid) return null;
  try {
    await sendPushToUids([uid], { title, body, url: "/alumnos/" });
  } catch (e) {
    console.error("[push] No se pudo avisar del pago: " + ((e && e.message) || e));
  }
  return null;
});

// Aviso publicado -> avisar a los alumnos de ese curso. El aviso lo
// publica la maestra o el admin desde el portal (escritura directa en
// Firestore) o el asistente con assistantConfirmAction, así que el
// aviso vive en un trigger onCreate sobre announcements. Solo se avisa
// a alumnos activos de ese curso y con cuenta vinculada. Nunca lanza.
exports.onAnnouncementCreated = functions.firestore.document("announcements/{announcementId}").onCreate(async (snap, context) => {
  const a = (snap && snap.data()) || {};
  const courseId = a.courseId || "";
  if (!courseId) return null;
  let courseName = "tu curso";
  try {
    const csnap = await db.collection("courses").doc(courseId).get();
    if (csnap.exists && (csnap.data() || {}).name) courseName = csnap.data().name;
  } catch (e) { /* sin nombre se usa "tu curso" */ }
  let studentsSnap;
  try {
    studentsSnap = await db.collection("students").where("courseId", "==", courseId).get();
  } catch (e) {
    console.error("[push] No se pudo listar los alumnos del curso: " + ((e && e.message) || e));
    return null;
  }
  const uids = new Set();
  studentsSnap.forEach(d => {
    const st = d.data() || {};
    if (st.archived === true) return;
    if (st.authUid) uids.add(st.authUid);
  });
  if (!uids.size) return null;
  try {
    await sendPushToUids([...uids], {
      title: "Nuevo aviso en " + courseName,
      body: (a.title || "Aviso") + "",
      url: "/alumnos/",
    });
  } catch (e) {
    console.error("[push] No se pudo avisar del aviso: " + ((e && e.message) || e));
  }
  return null;
});

// Documento de inscripción subido -> avisar solo a la maestra del
// alumno (v42.40). El alumno sube directo a Storage y escribe en
// students/{studentId}/docs, así que el aviso vive en un trigger
// onCreate sobre el documento: un push por cada documento creado
// (decisión del usuario: uno por documento, no uno por alumno). No se
// avisa si la ficha no tiene maestra, si el alumno está archivado, ni
// si quien subió el documento es la propia maestra (uploadedBy ==
// teacherId: lo subió ella misma desde la ficha). Nunca lanza.
exports.onStudentDocCreated = functions.firestore.document("students/{studentId}/docs/{docId}").onCreate(async (snap, context) => {
  const doc = (snap && snap.data()) || {};
  let st = null;
  try {
    const stSnap = await db.collection("students").doc(context.params.studentId).get();
    if (stSnap.exists) st = stSnap.data() || {};
  } catch (e) { /* sin ficha no hay a quién avisar */ }
  if (!st || !st.teacherId) return null;
  if (st.archived === true) return null;
  if (doc.uploadedBy && doc.uploadedBy === st.teacherId) return null;
  try { await sendDocumentPush(st, doc); } catch (e) {
    console.error("[push] No se pudo avisar del documento: " + ((e && e.message) || e));
  }
  return null;
});

// ---------- Avisos de preguntas, prueba y clase (v42.54) ----------
// Título de la tarea ligada a una pregunta (v42.56), "" si es general.
function questionTaskTitle(q) {
  const t = q && q.taskRef && typeof q.taskRef.title === "string" ? q.taskRef.title.trim() : "";
  return t.slice(0, 120);
}
// Pregunta nueva -> avisar a la maestra de la ficha (teacherId de la
// pregunta, amarrado por reglas a la ficha). Admin/gestora NO reciben
// push de cada pregunta (la ven en el portal); solo la maestra, igual
// que comprobantes y documentos. Si la maestra es también la alumna
// que pregunta (doble rol), no se avisa a sí misma. Nunca lanza.
exports.onQuestionCreated = functions.firestore.document("questions/{questionId}").onCreate(async (snap, context) => {
  const q = (snap && snap.data()) || {};
  const teacherUid = q.teacherId || "";
  if (!teacherUid || teacherUid === q.studentAuthUid) return null;
  let courseName = "";
  try {
    if (q.courseId) {
      const csnap = await db.collection("courses").doc(q.courseId).get();
      if (csnap.exists) courseName = (csnap.data() || {}).name || "";
    }
  } catch (e) { /* sin nombre de curso el aviso sale igual */ }
  const name = q.studentName || "Un alumno";
  try {
    await sendPushToUids([teacherUid], {
      title: "Nueva pregunta de un alumno",
      body: name + (courseName ? " (" + courseName + ")" : "") + (questionTaskTitle(q) ? " te escribió una pregunta sobre la tarea «" + questionTaskTitle(q) + "»." : " te escribió una pregunta."),
      url: "/maestros/",
    });
  } catch (e) {
    console.error("[push] No se pudo avisar de la pregunta: " + ((e && e.message) || e));
  }
  return null;
});

// Respuesta de la maestra -> avisar al alumno. Solo en la transición
// pendiente -> respondida (o respuesta que pasa de vacía a texto):
// editar una respuesta ya dada no vuelve a avisar. Nunca lanza.
exports.onQuestionAnswered = functions.firestore.document("questions/{questionId}").onUpdate(async (change, context) => {
  const before = (change.before && change.before.data()) || {};
  const after = (change.after && change.after.data()) || {};
  const wasAnswered = before.status === "respondida" || !!(before.answer && String(before.answer).trim());
  const isAnswered = after.status === "respondida" && !!(after.answer && String(after.answer).trim());
  if (wasAnswered || !isAnswered) return null;
  const uid = after.studentAuthUid || "";
  if (!uid || uid === after.answeredBy) return null;
  try {
    await sendPushToUids([uid], {
      title: "Tu maestro te respondió",
      body: questionTaskTitle(after) ? "Ya tienes respuesta a tu pregunta sobre la tarea «" + questionTaskTitle(after) + "» en el portal." : "Ya tienes respuesta a tu pregunta en el portal.",
      url: "/alumnos/",
    });
  } catch (e) {
    console.error("[push] No se pudo avisar de la respuesta: " + ((e && e.message) || e));
  }
  return null;
});

// Comentario en el hilo de una pregunta (v42.56) -> avisar a la otra
// parte: si escribió el alumno, a su maestra; si escribió la maestra,
// al alumno. La primera respuesta del maestro no pasa por aquí (es el
// update de la pregunta, onQuestionAnswered), así no hay doble aviso.
// Nunca lanza.
exports.onQuestionReplyCreated = functions.firestore.document("questions/{questionId}/replies/{replyId}").onCreate(async (snap, context) => {
  const r = (snap && snap.data()) || {};
  let q = null;
  try {
    const qSnap = await db.collection("questions").doc(context.params.questionId).get();
    if (qSnap.exists) q = qSnap.data() || {};
  } catch (e) { /* sin pregunta no hay a quién avisar */ }
  if (!q) return null;
  const task = questionTaskTitle(q);
  try {
    if (r.authorRole === "alumno") {
      const teacherUid = q.teacherId || "";
      if (!teacherUid || teacherUid === r.authorUid) return null;
      await sendPushToUids([teacherUid], {
        title: "Nuevo comentario de un alumno",
        body: (q.studentName || "Un alumno") + (task ? " siguió la conversación sobre la tarea «" + task + "»." : " siguió la conversación de su pregunta."),
        url: "/maestros/",
      });
    } else if (r.authorRole === "maestro") {
      const uid = q.studentAuthUid || "";
      if (!uid || uid === r.authorUid) return null;
      await sendPushToUids([uid], {
        title: "Tu maestro te respondió",
        body: task ? "Tienes un comentario nuevo sobre la tarea «" + task + "» en el portal." : "Tienes un comentario nuevo en tu pregunta del portal.",
        url: "/alumnos/",
      });
    }
  } catch (e) {
    console.error("[push] No se pudo avisar del comentario: " + ((e && e.message) || e));
  }
  return null;
});

// Aviso de prueba (v42.54): cada quien se manda push SOLO a sí mismo
// desde Mi cuenta, para comprobar la entrega extremo a extremo sin
// molestar a nadie. Límite: 1 por minuto y 10 al día por persona
// (registro solo del servidor en pushTestLog/{uid}; las reglas no
// abren esa colección a clientes). Devuelve cuántos teléfonos
// recibieron y cuántos fallaron, para que el portal lo muestre.
const PUSH_TEST_MIN_GAP_MS = 60 * 1000;
const PUSH_TEST_MAX_PER_DAY = 10;
exports.sendTestPush = functions.https.onCall(async (data, context) => {
  if (!context.auth || !context.auth.uid) {
    throw new functions.https.HttpsError("unauthenticated", "Inicia sesión para enviar el aviso de prueba.");
  }
  const uid = context.auth.uid;
  const portal = data && data.portal === "alumnos" ? "/alumnos/" : "/maestros/";
  const now = Date.now();
  const day = paymentDayYMDInZone(now, DEFAULT_CLASS_TIMEZONE);
  const logRef = db.collection("pushTestLog").doc(uid);
  let log = {};
  try {
    const snap = await logRef.get();
    if (snap.exists) log = snap.data() || {};
  } catch (e) { /* sin registro se trata como primera prueba */ }
  if (log.lastAt && now - log.lastAt < PUSH_TEST_MIN_GAP_MS) {
    throw new functions.https.HttpsError("resource-exhausted", "Espera un minuto entre avisos de prueba.");
  }
  const countToday = log.day === day ? (log.count || 0) : 0;
  if (countToday >= PUSH_TEST_MAX_PER_DAY) {
    throw new functions.https.HttpsError("resource-exhausted", "Ya enviaste los avisos de prueba de hoy. Inténtalo mañana.");
  }
  const res = await sendPushToUids([uid], {
    title: "Aviso de prueba de Gecatech",
    body: "Si ves esto, los avisos del portal llegan a tu teléfono.",
    url: portal,
  });
  try { await logRef.set({ lastAt: now, day, count: countToday + 1 }, { merge: true }); } catch (e) { /* el límite es de cortesía */ }
  return { ok: true, sent: res.sent, failed: res.failed };
});

// Recordatorio de clase (v42.54): función programada cada 5 minutos.
// Para cada clase activa calcula su próxima ocurrencia (días, hora y
// zona de la clase) y, si empieza dentro de la ventana de aviso
// (entre 25 y 30 minutos, para que con la corrida cada 5 minutos
// caiga una sola vez), avisa a los alumnos activos de ese grupo con
// cuenta vinculada. Anti-duplicado: documento classReminders/
// {classId}_{fecha} creado en transacción; si ya existe, no se
// repite aunque la función corra dos veces. El aviso lleva al portal
// de alumnos (ahí está el botón Entrar a mi clase con el Meet), no
// expone el enlace de Meet en la notificación. Costo: 288 corridas
// cortas al día leyendo la colección classes (decenas de documentos)
// y, solo en ventana, los alumnos del grupo: centavos al mes en
// Blaze, dentro de lo que ya se paga. Riesgo: si una corrida se
// retrasa más de 5 minutos el aviso puede salir tarde o no salir
// (la ventana es de 5 minutos); se acepta, es un recordatorio.
const CLASS_REMINDER_LEAD_MS = 30 * 60 * 1000;
const CLASS_REMINDER_WINDOW_MS = 5 * 60 * 1000;
// ¿La próxima ocurrencia de esta clase cae en la ventana de aviso?
// Devuelve {ymd, instant} o null. Puro (usa nextClassOccurrence).
function classReminderDue(cl, nowMs) {
  if (!cl || cl.active === false) return null;
  const occ = nextClassOccurrence(cl.days, cl.startTime, cl.timezone, nowMs);
  if (!occ) return null;
  const diff = occ.instant - nowMs;
  if (diff > CLASS_REMINDER_LEAD_MS - CLASS_REMINDER_WINDOW_MS && diff <= CLASS_REMINDER_LEAD_MS) return occ;
  return null;
}
async function runClassReminders(nowMs) {
  const now = typeof nowMs === "number" ? nowMs : Date.now();
  let classesSnap;
  try {
    classesSnap = await db.collection("classes").get();
  } catch (e) {
    console.error("[push] Recordatorio de clase: no se pudieron leer las clases: " + ((e && e.message) || e));
    return { checked: 0, sent: 0 };
  }
  let sentTotal = 0;
  const jobs = [];
  classesSnap.forEach(d => {
    const cl = d.data() || {};
    const occ = classReminderDue(cl, now);
    if (occ) jobs.push({ id: d.id, cl, occ });
  });
  for (const job of jobs) {
    // Anti-duplicado por clase y fecha de la ocurrencia.
    const markRef = db.collection("classReminders").doc(job.id + "_" + job.occ.ymd);
    let claimed = false;
    try {
      claimed = await db.runTransaction(async (tx) => {
        const snap = await tx.get(markRef);
        if (snap.exists) return false;
        tx.set(markRef, { classId: job.id, date: job.occ.ymd, sentAt: now });
        return true;
      });
    } catch (e) {
      console.error("[push] Recordatorio de clase: no se pudo marcar " + job.id + ": " + ((e && e.message) || e));
      continue;
    }
    if (!claimed) continue;
    let courseName = "tu curso";
    try {
      if (job.cl.courseId) {
        const csnap = await db.collection("courses").doc(job.cl.courseId).get();
        if (csnap.exists && (csnap.data() || {}).name) courseName = csnap.data().name;
      }
    } catch (e) { /* sin nombre se usa "tu curso" */ }
    let studentsSnap;
    try {
      studentsSnap = await db.collection("students").where("classId", "==", job.id).get();
    } catch (e) {
      console.error("[push] Recordatorio de clase: no se pudieron listar alumnos de " + job.id + ": " + ((e && e.message) || e));
      continue;
    }
    const uids = new Set();
    studentsSnap.forEach(d => {
      const st = d.data() || {};
      if (st.archived === true) return;
      if (st.authUid) uids.add(st.authUid);
    });
    if (!uids.size) continue;
    const res = await sendPushToUids([...uids], {
      title: "Tu clase empieza en 30 minutos",
      body: courseName + " · Entra desde tu portal con el botón Entrar a mi clase.",
      url: "/alumnos/",
    });
    sentTotal += res.sent;
    console.log("[push] Recordatorio de clase " + job.id + " (" + job.occ.ymd + "): " + res.sent + " enviado(s), " + res.failed + " fallido(s).");
  }
  return { checked: jobs.length, sent: sentTotal };
}
exports.classReminders = functions.runWith({ timeoutSeconds: 120, memory: "256MB" })
  .pubsub.schedule("*/5 * * * *")
  .timeZone(DEFAULT_CLASS_TIMEZONE)
  .onRun(async () => runClassReminders(Date.now()));

exports.dailyFirestoreBackup = functions
  .runWith({
    timeoutSeconds: DAILY_BACKUP_TIMEOUT_SECONDS,
    memory: DAILY_BACKUP_MEMORY,
    maxInstances: DAILY_BACKUP_MAX_INSTANCES,
  })
  .pubsub.schedule(DAILY_BACKUP_SCHEDULE)
  .timeZone(DAILY_BACKUP_TIME_ZONE)
  .onRun(async () => {
    return runDailyFirestoreBackup();
  });
