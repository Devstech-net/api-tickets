import crypto from 'crypto';
import mssql from 'mssql';
import SftpClient from 'ssh2-sftp-client';
import 'multer';

import { env } from '../config/env';
import { Ticket, TicketCategory, TicketActivity, TicketStatus } from '../types';
import { poolPromise } from '../config/database';

// SQL Server GETDATE() corre en zona horaria UTC-6 (sin DST).
// El driver mssql/tedious (useUTC: true) interpreta esos DATETIME ingenuos como UTC.
// Sumamos +6 horas para obtener el instante UTC real y permitir formateo consistente
// en zona horaria de Colombia (America/Bogota, UTC-5).
const SQL_SERVER_UTC_OFFSET_MS = 6 * 60 * 60 * 1000;

const normalizeSqlServerDate = (value: Date | string | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (isNaN(date.getTime())) return null;
  return new Date(date.getTime() + SQL_SERVER_UTC_OFFSET_MS).toISOString();
};

const normalizeTicketDates = (ticket: any): Ticket => ({
  ...ticket,
  created_at: normalizeSqlServerDate(ticket.created_at) || ticket.created_at,
  updated_at: ticket.updated_at ? (normalizeSqlServerDate(ticket.updated_at) || ticket.updated_at) : ticket.updated_at,
});

const normalizeActivityDates = (activity: any): TicketActivity => ({
  ...activity,
  created_at: normalizeSqlServerDate(activity.created_at) || activity.created_at,
});

const normalizeAttachmentDates = (attachment: any): any => ({
  ...attachment,
  created_at: normalizeSqlServerDate(attachment.created_at) || attachment.created_at,
});

export const ticketService = {
  getAllCategories: async (): Promise<TicketCategory[]> => {
    const pool = await poolPromise;
    const result = await pool.request().query('SELECT * FROM tbl_S_qualitor_tickets_categories WHERE is_active = 1');
    return result.recordset;
  },

  resolveEquivalentUserIds: async (userInput: number | string): Promise<number[]> => {
    const pool = await poolPromise;
    const num = Number(userInput);
    const isNum = !isNaN(num) && Number.isInteger(num) && num > 0 && num <= 2147483647;
    const str = String(userInput).trim();

    const req = pool.request();
    req.input('strVal', mssql.NVarChar(50), str);
    let q = 'SELECT id, id_old, personalId FROM FidelissaCRM.dbo.tbl_S_qualitor_user WHERE personalId = @strVal';
    if (isNum) {
      req.input('numVal', mssql.Int, num);
      q += ' OR id = @numVal OR id_old = @numVal';
    }

    const users = (await req.query(q)).recordset;
    const idSet = new Set<number>();
    if (isNum) idSet.add(num);
    for (const u of users) {
      if (u.id) idSet.add(Number(u.id));
      if (u.id_old) idSet.add(Number(u.id_old));
    }
    return Array.from(idSet);
  },

  getTickets: async (status?: string, uid?: string, idUser?: number | string): Promise<Ticket[]> => {
    const pool = await poolPromise;
    let query = `
      SELECT
        t.*,
        c.name as categoryName,
        rep_u.fullname as userName,
        rep_u.personalId as userDocument,
        COALESCE(rep_dt_old.description, rep_dt_id.description) as userDocumentType
      FROM tbl_S_qualitor_tickets_records t WITH (NOLOCK)
      LEFT JOIN tbl_S_qualitor_tickets_categories c WITH (NOLOCK) ON c.id = t.idCategory
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_user rep_u_id WITH (NOLOCK) ON rep_u_id.id = t.idUser
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_user rep_u_old WITH (NOLOCK) ON rep_u_old.id_old = t.idUser
      CROSS APPLY (
        SELECT
          CASE
            WHEN t.id <= 2412 AND t.idUser NOT IN (22289, 23447) THEN COALESCE(rep_u_old.personalId, rep_u_id.personalId)
            ELSE COALESCE(rep_u_id.personalId, rep_u_old.personalId)
          END AS personalId,
          CASE
            WHEN t.id <= 2412 AND t.idUser NOT IN (22289, 23447) THEN COALESCE(rep_u_old.fullname, rep_u_id.fullname)
            ELSE COALESCE(rep_u_id.fullname, rep_u_old.fullname)
          END AS fullname,
          CASE
            WHEN t.id <= 2412 AND t.idUser NOT IN (22289, 23447) THEN COALESCE(rep_u_old.documentTypeId, rep_u_id.documentTypeId)
            ELSE COALESCE(rep_u_id.documentTypeId, rep_u_old.documentTypeId)
          END AS documentTypeId
      ) rep_u
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_documentType rep_dt_old WITH (NOLOCK) ON rep_dt_old.id_old = rep_u.documentTypeId
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_documentType rep_dt_id WITH (NOLOCK) ON rep_dt_id.id = rep_u.documentTypeId AND rep_dt_old.id IS NULL
      WHERE 1=1
    `;
    const request = pool.request();

    if (status) {
      query += ' AND t.status = @status';
      request.input('status', mssql.NVarChar, status);
    }
    if (uid) {
      query += ' AND t.uid LIKE @uid';
      request.input('uid', mssql.NVarChar, `%${uid}%`);
    }
    if (idUser !== undefined && idUser !== null && String(idUser).trim() !== '') {
      const equivalentIds = await ticketService.resolveEquivalentUserIds(idUser);
      if (equivalentIds.length > 0) {
        const paramNames = equivalentIds.map((id, index) => {
          const paramName = `userEquivalentId_${index}`;
          request.input(paramName, mssql.Int, id);
          return `@${paramName}`;
        });
        query += ` AND t.idUser IN (${paramNames.join(', ')})`;
      }
    }

    query += ' ORDER BY t.created_at DESC';
    const result = await request.query(query);

    // Deduplicar por id en caso de múltiples coincidencias en tablas legacy de usuario
    const seenIds = new Set<number>();
    const tickets: Ticket[] = [];
    for (const row of result.recordset) {
      if (!seenIds.has(row.id)) {
        seenIds.add(row.id);
        tickets.push(normalizeTicketDates(row));
      }
    }

    if (tickets.length === 0) return [];

    // Fetch attachments for all retrieved tickets
    const ticketIds = tickets.map(t => t.id);
    const attachmentsResult = await pool.request()
      .query(`SELECT * FROM tbl_S_qualitor_tickets_attachments WITH (NOLOCK) WHERE idTicket IN (${ticketIds.join(',')})`);

    const attachments = attachmentsResult.recordset.map(normalizeAttachmentDates);

    // Map attachments to tickets
    return tickets.map(ticket => ({
      ...ticket,
      attachments: attachments.filter((a: any) => a.idTicket === ticket.id)
    }));
  },

  getTicketById: async (id: number): Promise<Ticket | null> => {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('id', mssql.Int, id)
      .query(`
        SELECT t.*, c.name as categoryName 
        FROM tbl_S_qualitor_tickets_records t
        LEFT JOIN tbl_S_qualitor_tickets_categories c ON c.id = t.idCategory
        WHERE t.id = @id
      `);

    const rawTicket = result.recordset[0] || null;
    if (!rawTicket) return null;
    const ticket = normalizeTicketDates(rawTicket);
    ticket.attachments = await ticketService.getAttachmentsByTicketId(ticket.id);
    return ticket;
  },

  getTicketByUid: async (uid: string): Promise<Ticket | null> => {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('uid', mssql.NVarChar, uid)
      .query(`
        SELECT t.*, c.name as categoryName 
        FROM tbl_S_qualitor_tickets_records t
        LEFT JOIN tbl_S_qualitor_tickets_categories c ON c.id = t.idCategory
        WHERE t.uid = @uid
      `);

    const rawTicket = result.recordset[0] || null;
    if (!rawTicket) return null;
    const ticket = normalizeTicketDates(rawTicket);
    ticket.attachments = await ticketService.getAttachmentsByTicketId(ticket.id);
    return ticket;
  },

  createTicket: async (data: any): Promise<Ticket> => {
    const pool = await poolPromise;

    // Verificar si la categoría elegida es "Códigos duplicados"
    const catResult = await pool.request()
      .input('idCategory', mssql.Int, data.idCategory)
      .query('SELECT name FROM tbl_S_qualitor_tickets_categories WHERE id = @idCategory');

    const category = catResult.recordset[0];
    const categoryName = category ? category.name : '';
    const isCodigosDuplicados = categoryName
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim() === 'codigos duplicados';

    if (isCodigosDuplicados) {
      if (!data.codigo || !String(data.codigo).trim()) {
        const err: any = new Error('El código es obligatorio para la categoría Códigos duplicados');
        err.statusCode = 400;
        throw err;
      }
    }

    if (data.codigo && String(data.codigo).trim()) {
      const codigoTrimmed = String(data.codigo).trim();
      const equivalentIds = await ticketService.resolveEquivalentUserIds(data.idUser);
      if (equivalentIds.length > 0) {
        const checkReq = pool.request();
        checkReq.input('dupCodigo', mssql.NVarChar(100), codigoTrimmed);
        const paramNames = equivalentIds.map((id, index) => {
          const paramName = `checkUserEqId_${index}`;
          checkReq.input(paramName, mssql.Int, id);
          return `@${paramName}`;
        });
        const dupCheckResult = await checkReq.query(`
          SELECT TOP 1 id FROM tbl_S_qualitor_tickets_records
          WHERE idUser IN (${paramNames.join(', ')})
            AND LOWER(LTRIM(RTRIM(codigo))) = LOWER(LTRIM(RTRIM(@dupCodigo)))
        `);

        if (dupCheckResult.recordset.length > 0) {
          const err: any = new Error('el codigo que estas registrando, ya fué registrado anteriormente!');
          err.statusCode = 400;
          throw err;
        }
      }
    }

    // Si viene createdByUserId (creación desde el Backoffice en nombre de un cliente),
    // validar que el creador tenga un perfil de administrador activo (rol 3 o rol 4) en la BD
    let resolvedCreatedByUserId: number | null = null;
    let resolvedCreatedByName: string | null = null;

    if (data.createdByUserId !== undefined && data.createdByUserId !== null) {
      const creatorIdNum = Number(data.createdByUserId);
      if (isNaN(creatorIdNum) || creatorIdNum <= 0) {
        const err: any = new Error('El identificador del administrador creador no es válido.');
        err.statusCode = 400;
        throw err;
      }

      const creatorRes = await pool.request()
        .input('creatorId', mssql.Int, creatorIdNum)
        .query(`
          SELECT TOP 1 id, id_old, fullname, personalId, role, activate
          FROM FidelissaCRM.dbo.tbl_S_qualitor_user WITH (NOLOCK)
          WHERE (id = @creatorId OR id_old = @creatorId) AND role IN (3, 4) AND activate = 1
          ORDER BY CASE WHEN id = @creatorId THEN 1 ELSE 2 END
        `);

      const creator = creatorRes.recordset[0];
      if (!creator) {
        const err: any = new Error('No tienes el perfil de administrador autorizado para crear tickets asignados a otro usuario.');
        err.statusCode = 403;
        throw err;
      }

      resolvedCreatedByUserId = Number(creator.id);
      resolvedCreatedByName = (creator.fullname || data.createdByName || `Admin ${creator.personalId || creator.id}`)
        .replace(/[\r\n]+/g, ' ')
        .trim()
        .substring(0, 150);

      // Verificar que el usuario cliente asignado exista
      const clientCheck = await pool.request()
        .input('clientUserId', mssql.Int, data.idUser)
        .query(`
          SELECT TOP 1 id FROM FidelissaCRM.dbo.tbl_S_qualitor_user WITH (NOLOCK)
          WHERE id = @clientUserId OR id_old = @clientUserId
        `);
      if (clientCheck.recordset.length === 0) {
        const err: any = new Error('El usuario cliente seleccionado no existe en el sistema.');
        err.statusCode = 400;
        throw err;
      }
    }

    const transaction = new mssql.Transaction(pool);

    try {
      await transaction.begin();

      const title = data.title ? String(data.title).substring(0, 100) : '';
      const description = data.description ? String(data.description).substring(0, 1000) : '';
      const priority = data.priority ? String(data.priority).substring(0, 50) : 'Medium';
      const codigo = (data.codigo && String(data.codigo).trim()) ? String(data.codigo).trim().substring(0, 100) : null;

      const result = await transaction.request()
        .input('idUser', mssql.Int, data.idUser)
        .input('idCategory', mssql.Int, data.idCategory)
        .input('title', mssql.NVarChar(100), title)
        .input('description', mssql.NVarChar(mssql.MAX), description)
        .input('priority', mssql.NVarChar(50), priority)
        .input('codigo', mssql.NVarChar(100), codigo)
        .input('createdByUserId', mssql.Int, resolvedCreatedByUserId)
        .input('createdByName', mssql.NVarChar(150), resolvedCreatedByName)
        .query(`
          INSERT INTO tbl_S_qualitor_tickets_records (idUser, idCategory, title, description, priority, status, codigo, createdByUserId, createdByName)
          OUTPUT INSERTED.*
          VALUES (@idUser, @idCategory, @title, @description, @priority, 'Open', @codigo, @createdByUserId, @createdByName)
        `);

      const insertedTicket = result.recordset[0];

      // Registrar actividad de trazabilidad indicando cuál administrador creó el ticket en nombre del cliente
      if (resolvedCreatedByUserId && resolvedCreatedByName) {
        await new mssql.Request(transaction)
          .input('idTicket', mssql.Int, insertedTicket.id)
          .input('author', mssql.NVarChar(150), resolvedCreatedByName)
          .input('content', mssql.NVarChar(mssql.MAX), `PQR creado por administrador (${resolvedCreatedByName}) asignado al usuario cliente`)
          .query(`
            INSERT INTO tbl_S_qualitor_tickets_activities (idTicket, type, author, authorRole, content, statusBadge)
            VALUES (@idTicket, 'creation', @author, 'Admin', @content, 'Open')
          `);
      }

      const ticket = normalizeTicketDates(insertedTicket);
      await transaction.commit();
      return ticket;
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  },

  addAttachment: async (ticketId: number, file: Express.Multer.File): Promise<{ id?: number, url: string, name: string, type?: string, size?: string }> => {
    const sftp = new SftpClient();
    const safeOriginalName = (file.originalname || 'evidencia.jpg').replace(/[^a-zA-Z0-9._-]/g, '_');
    const fileName = `${Date.now()}-${safeOriginalName}`;
    const remoteDir = `/uploads/tickets/${ticketId}`;
    const remotePath = `${remoteDir}/${fileName}`;

    try {
      await sftp.connect({
        host: env.HOST_FTP,
        port: 22,
        username: env.USER_FTP,
        password: env.PASS_FTP,
      });

      const dirExists = await sftp.exists(remoteDir);
      if (!dirExists) {
        await sftp.mkdir(remoteDir, true);
        try {
          await sftp.chmod(remoteDir, 0o777);
        } catch (_) {}
      }

      await sftp.put(file.buffer, remotePath);
      try {
        await sftp.chmod(remotePath, 0o666);
      } catch (_) {}

      const baseUrl = env.URL_TICKETS.replace(/\/+$/, '');
      const cleanRemotePath = remotePath.startsWith('/') ? remotePath : `/${remotePath}`;
      let fileUrl: string;
      if (baseUrl.endsWith('/uploads/tickets') && cleanRemotePath.startsWith('/uploads/tickets')) {
        fileUrl = `${baseUrl}${cleanRemotePath.replace('/uploads/tickets', '')}`;
      } else {
        fileUrl = `${baseUrl}${cleanRemotePath}`;
      }

      const pool = await poolPromise;
      const insertRes = await pool.request()
        .input('idTicket', mssql.Int, ticketId)
        .input('name', mssql.NVarChar(255), file.originalname)
        .input('type', mssql.NVarChar(50), file.mimetype || 'image/jpeg')
        .input('url', mssql.NVarChar(mssql.MAX), fileUrl)
        .input('size', mssql.NVarChar(50), `${(file.size / 1024).toFixed(2)} KB`)
        .query(`
          INSERT INTO tbl_S_qualitor_tickets_attachments (idTicket, name, type, url, size)
          OUTPUT INSERTED.*
          VALUES (@idTicket, @name, @type, @url, @size)
        `);

      const inserted = insertRes.recordset[0];
      return {
        id: inserted?.id,
        url: fileUrl,
        name: file.originalname,
        type: inserted?.type || file.mimetype || 'image/jpeg',
        size: inserted?.size || `${(file.size / 1024).toFixed(2)} KB`,
      };
    } finally {
      await sftp.end();
    }
  },

  deleteTicket: async (id: number): Promise<boolean> => {
    const pool = await poolPromise;
    await pool.request()
      .input('id', mssql.Int, id)
      .query(`
        DELETE FROM tbl_S_qualitor_tickets_attachments WHERE idTicket = @id;
        DELETE FROM tbl_S_qualitor_tickets_activities WHERE idTicket = @id;
        DELETE FROM tbl_S_qualitor_tickets_records WHERE id = @id;
      `);
    return true;
  },

  updateTicket: async (
    id: number,
    updates: {
      status?: TicketStatus;
      idCategory?: number;
      author: string;
      authorRole?: TicketActivity['authorRole'];
    }
  ): Promise<Ticket | null> => {
    const pool = await poolPromise;
    const oldTicket = await ticketService.getTicketById(id);
    if (!oldTicket) return null;

    const authorRole = updates.authorRole || 'Admin';
    const setClauses: string[] = [];
    const req = pool.request().input('id', mssql.Int, id);

    let statusChanged = false;
    let categoryChanged = false;
    let newCategoryName = '';

    if (updates.status && updates.status !== oldTicket.status) {
      setClauses.push('status = @status');
      req.input('status', mssql.NVarChar, updates.status);
      statusChanged = true;
    }

    if (updates.idCategory !== undefined && Number(updates.idCategory) !== Number(oldTicket.idCategory)) {
      const catCheck = await pool.request()
        .input('idCategory', mssql.Int, updates.idCategory)
        .query('SELECT id, name FROM tbl_S_qualitor_tickets_categories WHERE id = @idCategory AND is_active = 1');

      if (catCheck.recordset.length === 0) {
        const err: any = new Error('La tipificación seleccionada no es válida');
        err.statusCode = 400;
        throw err;
      }

      newCategoryName = catCheck.recordset[0].name;
      setClauses.push('idCategory = @idCategory');
      req.input('idCategory', mssql.Int, updates.idCategory);
      categoryChanged = true;
    }

    if (setClauses.length > 0) {
      setClauses.push('updated_at = GETDATE()');
      await req.query(`UPDATE tbl_S_qualitor_tickets_records SET ${setClauses.join(', ')} WHERE id = @id`);
    }

    if (statusChanged && updates.status) {
      await ticketService.addActivity({
        idTicket: id,
        type: 'status_change',
        author: updates.author,
        authorRole,
        content: `Status updated from ${oldTicket.status} to ${updates.status}`,
        statusBadge: updates.status,
      });
    }

    if (categoryChanged) {
      const oldCategoryName = oldTicket.categoryName || String(oldTicket.idCategory);
      await ticketService.addActivity({
        idTicket: id,
        type: 'category_change',
        author: updates.author,
        authorRole,
        content: `Tipificación actualizada de "${oldCategoryName}" a "${newCategoryName}"`,
        statusBadge: newCategoryName,
      });
    }

    return ticketService.getTicketById(id);
  },

  updateStatus: async (id: number, status: TicketStatus, author: string, authorRole: TicketActivity['authorRole'] = 'Admin'): Promise<Ticket | null> => {
    return ticketService.updateTicket(id, { status, author, authorRole });
  },

  bulkCloseTickets: async (data: {
    ticketIds: number[];
    observations: string;
    author: string;
    authorRole?: TicketActivity['authorRole'];
  }): Promise<{
    closedCount: number;
    closedIds: number[];
    alreadyClosedIds: number[];
    notFoundIds: number[];
    closedBy: string;
    closedAt: string;
    observations: string;
  }> => {
    const pool = await poolPromise;
    const uniqueIds = Array.from(new Set(data.ticketIds.map(Number).filter((n) => !isNaN(n) && n > 0)));
    const authorRole = data.authorRole || 'Admin';
    const observations = data.observations.trim();

    if (uniqueIds.length === 0) {
      const err: any = new Error('Debes seleccionar al menos un ticket válido');
      err.statusCode = 400;
      throw err;
    }

    const transaction = new mssql.Transaction(pool);

    try {
      await transaction.begin();

      // Obtener hora exacta de SQL Server para que todos los tickets del lote tengan la misma fecha/hora
      const nowRes = await new mssql.Request(transaction).query('SELECT GETDATE() AS closedAt');
      const rawClosedAt: Date = nowRes.recordset[0].closedAt;

      // Consultar estado actual de los tickets en bloques de 100
      const existingMap = new Map<number, string>();
      const CHUNK_SIZE = 100;
      for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
        const selReq = new mssql.Request(transaction);
        const paramNames = chunk.map((id, idx) => {
          const pName = `selId_${idx}`;
          selReq.input(pName, mssql.Int, id);
          return `@${pName}`;
        });
        const selRes = await selReq.query(`
          SELECT id, status
          FROM tbl_S_qualitor_tickets_records
          WHERE id IN (${paramNames.join(', ')})
        `);
        for (const row of selRes.recordset) {
          existingMap.set(Number(row.id), row.status);
        }
      }

      const toClose: { id: number; oldStatus: string }[] = [];
      const alreadyClosedIds: number[] = [];
      const notFoundIds: number[] = [];

      for (const id of uniqueIds) {
        const currentStatus = existingMap.get(id);
        if (!currentStatus) {
          notFoundIds.push(id);
        } else if (currentStatus === 'Closed') {
          alreadyClosedIds.push(id);
        } else {
          toClose.push({ id, oldStatus: currentStatus });
        }
      }

      if (toClose.length > 0) {
        // 1. Actualizar estado a Closed y updated_at en bloques de 100
        for (let i = 0; i < toClose.length; i += CHUNK_SIZE) {
          const chunk = toClose.slice(i, i + CHUNK_SIZE);
          const updReq = new mssql.Request(transaction);
          updReq.input('closedAt', mssql.DateTime, rawClosedAt);
          const paramNames = chunk.map((item, idx) => {
            const pName = `updId_${idx}`;
            updReq.input(pName, mssql.Int, item.id);
            return `@${pName}`;
          });
          await updReq.query(`
            UPDATE tbl_S_qualitor_tickets_records
            SET status = 'Closed', updated_at = @closedAt
            WHERE id IN (${paramNames.join(', ')})
          `);
        }

        // 2. Registrar actividades de cambio de estado + observaciones con quien cerró y hora exacta
        const ACT_CHUNK_SIZE = 50;
        const observationContent = `[Cierre masivo] ${observations}`;

        for (let i = 0; i < toClose.length; i += ACT_CHUNK_SIZE) {
          const chunk = toClose.slice(i, i + ACT_CHUNK_SIZE);
          const actReq = new mssql.Request(transaction);
          actReq.input('author', mssql.NVarChar(150), data.author);
          actReq.input('authorRole', mssql.NVarChar(50), authorRole);
          actReq.input('obsContent', mssql.NVarChar(mssql.MAX), observationContent);
          actReq.input('closedAt', mssql.DateTime, rawClosedAt);

          const valuesClauses: string[] = [];
          chunk.forEach((item, idx) => {
            const idParam = `actTicketId_${idx}`;
            const statusContentParam = `actStatusContent_${idx}`;
            actReq.input(idParam, mssql.Int, item.id);
            actReq.input(statusContentParam, mssql.NVarChar(mssql.MAX), `Status updated from ${item.oldStatus} to Closed`);

            valuesClauses.push(
              `(@${idParam}, 'status_change', @author, @authorRole, @${statusContentParam}, 'Closed', @closedAt)`,
              `(@${idParam}, 'message', @author, @authorRole, @obsContent, 'Closed', @closedAt)`
            );
          });

          await actReq.query(`
            INSERT INTO tbl_S_qualitor_tickets_activities (idTicket, type, author, authorRole, content, statusBadge, created_at)
            VALUES ${valuesClauses.join(', ')}
          `);
        }
      }

      await transaction.commit();

      const normalizedClosedAt = normalizeSqlServerDate(rawClosedAt) || new Date().toISOString();

      return {
        closedCount: toClose.length,
        closedIds: toClose.map((t) => t.id),
        alreadyClosedIds,
        notFoundIds,
        closedBy: data.author,
        closedAt: normalizedClosedAt,
        observations,
      };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  },

  bulkCloseFromExcel: async (
    items: Array<{
      ticketId: number;
      status: TicketStatus;
      observations: string;
      author: string;
    }>
  ): Promise<{
    processedCount: number;
    updatedCount: number;
    updatedIds: number[];
    alreadyInStatusIds: number[];
    notFoundIds: number[];
    createdUsers: Array<{ id: number; fullname: string }>;
    closedAt: string;
  }> => {
    const pool = await poolPromise;

    // Deduplicar por ticketId dentro del lote conservando el primer registro válido
    const dedupMap = new Map<
      number,
      { ticketId: number; status: TicketStatus; observations: string; author: string }
    >();
    for (const raw of items) {
      const id = Number(raw.ticketId);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (!dedupMap.has(id)) {
        dedupMap.set(id, {
          ticketId: id,
          status: raw.status || 'Closed',
          observations: raw.observations.trim(),
          author: raw.author.trim(),
        });
      }
    }

    const uniqueItems = Array.from(dedupMap.values());
    if (uniqueItems.length === 0) {
      const err: any = new Error('No hay registros válidos en el lote');
      err.statusCode = 400;
      throw err;
    }

    const transaction = new mssql.Transaction(pool);

    try {
      await transaction.begin();

      // 1. Obtener hora exacta de SQL Server para consistencia en todo el lote
      const nowRes = await new mssql.Request(transaction).query('SELECT GETDATE() AS closedAt');
      const rawClosedAt: Date = nowRes.recordset[0].closedAt;

      // 2. Asegurar que cada usuario autor exista en tbl_S_qualitor_user (crearlo una única vez si no existe)
      const distinctAuthors = Array.from(new Set(uniqueItems.map((it) => it.author)));
      const authorResolvedMap = new Map<string, string>();
      const createdUsers: Array<{ id: number; fullname: string }> = [];

      for (const authorName of distinctAuthors) {
        const lookupRes = await new mssql.Request(transaction)
          .input('fullname', mssql.NVarChar(150), authorName)
          .query(`
            SELECT TOP 1 id, fullname
            FROM FidelissaCRM.dbo.tbl_S_qualitor_user
            WHERE LOWER(LTRIM(RTRIM(fullname))) = LOWER(@fullname)
          `);

        if (lookupRes.recordset.length > 0) {
          authorResolvedMap.set(authorName, String(lookupRes.recordset[0].fullname).trim());
        } else {
          const slug = authorName
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 28) || 'cierre_excel';
          const hash = crypto
            .createHash('sha256')
            .update(authorName.toLowerCase())
            .digest('hex')
            .slice(0, 6);
          const username = `excel_${slug}_${hash}`.slice(0, 50);
          const personalId = `EXCEL_${hash.toUpperCase()}`.slice(0, 50);
          const email = `${slug}.${hash}@cierre-masivo.local`.slice(0, 150);
          const authKey = crypto.randomBytes(16).toString('hex');
          const lockedPasswordHash = '$2y$10$LOCKEDEXCELBULKCLOSEUSERONLY000000000000000000000000000';

          const insRes = await new mssql.Request(transaction)
            .input('username', mssql.NVarChar(50), username)
            .input('authKey', mssql.NVarChar(32), authKey)
            .input('passwordHash', mssql.NVarChar(255), lockedPasswordHash)
            .input('email', mssql.NVarChar(150), email)
            .input('fullname', mssql.NVarChar(150), authorName)
            .input('personalId', mssql.NVarChar(50), personalId)
            .query(`
              INSERT INTO FidelissaCRM.dbo.tbl_S_qualitor_user
                (id_old, username, auth_key, password_hash, password_reset_token, email, status, role, activate, documentTypeId, phone, fullname, personalId, stationId, extranjero, created_at, updated_at)
              OUTPUT INSERTED.id, INSERTED.fullname
              VALUES
                (0, @username, @authKey, @passwordHash, '', @email, 10, 3, 1, 1, 0, @fullname, @personalId, 0, 0, GETDATE(), GETDATE())
            `);

          const createdRow = insRes.recordset[0];
          const createdFullname = String(createdRow.fullname).trim();
          authorResolvedMap.set(authorName, createdFullname);
          createdUsers.push({ id: Number(createdRow.id), fullname: createdFullname });
        }
      }

      // 3. Consultar estado actual de los tickets del lote en bloques de 100
      const existingMap = new Map<number, string>();
      const CHUNK_SIZE = 100;
      const allIds = uniqueItems.map((it) => it.ticketId);
      for (let i = 0; i < allIds.length; i += CHUNK_SIZE) {
        const chunk = allIds.slice(i, i + CHUNK_SIZE);
        const selReq = new mssql.Request(transaction);
        const paramNames = chunk.map((id, idx) => {
          const pName = `exSelId_${idx}`;
          selReq.input(pName, mssql.Int, id);
          return `@${pName}`;
        });
        const selRes = await selReq.query(`
          SELECT id, status
          FROM tbl_S_qualitor_tickets_records
          WHERE id IN (${paramNames.join(', ')})
        `);
        for (const row of selRes.recordset) {
          existingMap.set(Number(row.id), row.status);
        }
      }

      const toUpdate: Array<{
        ticketId: number;
        oldStatus: string;
        status: TicketStatus;
        observations: string;
        author: string;
      }> = [];
      const alreadyInStatusIds: number[] = [];
      const notFoundIds: number[] = [];

      for (const item of uniqueItems) {
        const currentStatus = existingMap.get(item.ticketId);
        if (!currentStatus) {
          notFoundIds.push(item.ticketId);
        } else if (currentStatus === item.status) {
          alreadyInStatusIds.push(item.ticketId);
        } else {
          toUpdate.push({
            ticketId: item.ticketId,
            oldStatus: currentStatus,
            status: item.status,
            observations: item.observations,
            author: authorResolvedMap.get(item.author) || item.author,
          });
        }
      }

      if (toUpdate.length > 0) {
        // 4. Actualizar estatus agrupando por estatus destino en bloques de 100
        const byStatus = new Map<TicketStatus, number[]>();
        for (const row of toUpdate) {
          const list = byStatus.get(row.status) || [];
          list.push(row.ticketId);
          byStatus.set(row.status, list);
        }

        for (const [targetStatus, idsForStatus] of byStatus.entries()) {
          for (let i = 0; i < idsForStatus.length; i += CHUNK_SIZE) {
            const chunk = idsForStatus.slice(i, i + CHUNK_SIZE);
            const updReq = new mssql.Request(transaction);
            updReq.input('targetStatus', mssql.NVarChar(50), targetStatus);
            updReq.input('closedAt', mssql.DateTime, rawClosedAt);
            const paramNames = chunk.map((id, idx) => {
              const pName = `exUpdId_${idx}`;
              updReq.input(pName, mssql.Int, id);
              return `@${pName}`;
            });
            await updReq.query(`
              UPDATE tbl_S_qualitor_tickets_records
              SET status = @targetStatus, updated_at = @closedAt
              WHERE id IN (${paramNames.join(', ')})
            `);
          }
        }

        // 5. Insertar trazabilidad (status_change + observación) en bloques de 40 tickets
        const ACT_CHUNK_SIZE = 40;
        for (let i = 0; i < toUpdate.length; i += ACT_CHUNK_SIZE) {
          const chunk = toUpdate.slice(i, i + ACT_CHUNK_SIZE);
          const actReq = new mssql.Request(transaction);
          actReq.input('authorRole', mssql.NVarChar(50), 'Admin');
          actReq.input('closedAt', mssql.DateTime, rawClosedAt);

          const valuesClauses: string[] = [];
          chunk.forEach((item, idx) => {
            const idP = `exActId_${idx}`;
            const authorP = `exActAuth_${idx}`;
            const statusContentP = `exActStat_${idx}`;
            const obsP = `exActObs_${idx}`;
            const badgeP = `exActBadge_${idx}`;

            actReq.input(idP, mssql.Int, item.ticketId);
            actReq.input(authorP, mssql.NVarChar(150), item.author);
            actReq.input(statusContentP, mssql.NVarChar(mssql.MAX), `Status updated from ${item.oldStatus} to ${item.status}`);
            actReq.input(obsP, mssql.NVarChar(mssql.MAX), item.observations);
            actReq.input(badgeP, mssql.NVarChar(50), item.status);

            valuesClauses.push(
              `(@${idP}, 'status_change', @${authorP}, @authorRole, @${statusContentP}, @${badgeP}, @closedAt)`,
              `(@${idP}, 'message', @${authorP}, @authorRole, @${obsP}, @${badgeP}, @closedAt)`
            );
          });

          await actReq.query(`
            INSERT INTO tbl_S_qualitor_tickets_activities (idTicket, type, author, authorRole, content, statusBadge, created_at)
            VALUES ${valuesClauses.join(', ')}
          `);
        }
      }

      await transaction.commit();

      const normalizedClosedAt = normalizeSqlServerDate(rawClosedAt) || new Date().toISOString();

      return {
        processedCount: uniqueItems.length,
        updatedCount: toUpdate.length,
        updatedIds: toUpdate.map((t) => t.ticketId),
        alreadyInStatusIds,
        notFoundIds,
        createdUsers,
        closedAt: normalizedClosedAt,
      };
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  },

  addActivity: async (data: Omit<TicketActivity, 'id' | 'created_at'>): Promise<TicketActivity> => {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('idTicket', mssql.Int, data.idTicket)
      .input('type', mssql.NVarChar, data.type)
      .input('author', mssql.NVarChar, data.author)
      .input('authorRole', mssql.NVarChar, data.authorRole)
      .input('content', mssql.NVarChar, data.content)
      .input('statusBadge', mssql.NVarChar, data.statusBadge || null)
      .query(`
        INSERT INTO tbl_S_qualitor_tickets_activities (idTicket, type, author, authorRole, content, statusBadge)
        OUTPUT INSERTED.*
        VALUES (@idTicket, @type, @author, @authorRole, @content, @statusBadge)
      `);

    return normalizeActivityDates(result.recordset[0]);
  },

  getActivitiesByTicketId: async (ticketId: number): Promise<TicketActivity[]> => {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('ticketId', mssql.Int, ticketId)
      .query('SELECT * FROM tbl_S_qualitor_tickets_activities WHERE idTicket = @ticketId ORDER BY created_at DESC');
    return result.recordset.map(normalizeActivityDates);
  },

  getAttachmentsByTicketId: async (ticketId: number): Promise<any[]> => {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('ticketId', mssql.Int, ticketId)
      .query('SELECT * FROM tbl_S_qualitor_tickets_attachments WHERE idTicket = @ticketId');
    return result.recordset.map(normalizeAttachmentDates);
  },

  getCodeInfo: async (code: string): Promise<any | null> => {
    const pool = await poolPromise;
    const result = await pool.request()
      .input('cod', mssql.NVarChar, code)
      .query(`
        SELECT 
          vqc.cod, vqc.point, vqc.register_date, 
          COALESCE(sqc.created_at, vqc.created_at) as fechaCreacionCodigo,
          tsqu.fullname, tsqdt.description as documento, tsqu.personalId as numeroDocumento,
          tsqu.email, tsqu.address as userAddress, tsqu.phone, tsqu.personalId, tsqu.stationId, tsqs.name as stationName, 
          tsqc.nombre as ciudad, tsqdep.name as departamento,
          tsqs.brandId, tsqs.address, tsqb.name as marca
        FROM FidelissaCRM.dbo.vw_qualitor_code AS vqc
        LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_code AS sqc on sqc.cod = vqc.cod
        OUTER APPLY (
          SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_user u
          WHERE u.id_old = vqc.user_id_register OR u.id = vqc.user_id_register
          ORDER BY (CASE WHEN u.id_old = vqc.user_id_register THEN 1 ELSE 2 END)
        ) tsqu
        OUTER APPLY (
          SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_station s
          WHERE s.id_old = tsqu.stationId OR s.id = tsqu.stationId
          ORDER BY (CASE WHEN s.id_old = tsqu.stationId THEN 1 ELSE 2 END)
        ) tsqs
        OUTER APPLY (
          SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_city c
          WHERE c.id_old = tsqs.cityId OR c.id = tsqs.cityId
          ORDER BY (CASE WHEN c.id_old = tsqs.cityId THEN 1 ELSE 2 END)
        ) tsqc
        OUTER APPLY (
          SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_state st
          WHERE st.id_old = tsqc.stateId OR st.id = tsqc.stateId
          ORDER BY (CASE WHEN st.id_old = tsqc.stateId THEN 1 ELSE 2 END)
        ) tsqdep
        OUTER APPLY (
          SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_brand b
          WHERE b.id_old = tsqs.brandId OR b.id = tsqs.brandId
          ORDER BY (CASE WHEN b.id_old = tsqs.brandId THEN 1 ELSE 2 END)
        ) tsqb
        OUTER APPLY (
          SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_documentType dt
          WHERE dt.id_old = tsqu.documentTypeId OR dt.id = tsqu.documentTypeId
          ORDER BY (CASE WHEN dt.id_old = tsqu.documentTypeId THEN 1 ELSE 2 END)
        ) tsqdt
        WHERE vqc.cod = @cod
      `);
    return result.recordset[0] || null;
  },

  getUserInfo: async (id: number | string, code?: string, ticketId?: number): Promise<any | null> => {
    const pool = await poolPromise;
    const request = pool.request();
    const num = Number(id);
    const isNum = !isNaN(num) && Number.isInteger(num) && num > 0 && num <= 2147483647;
    const str = String(id).trim();
    const parsedTicketId = ticketId && !isNaN(Number(ticketId)) && Number(ticketId) > 0 ? Number(ticketId) : 0;

    request.input('str', mssql.NVarChar(50), str);
    request.input('ticketId', mssql.Int, parsedTicketId);
    if (isNum) {
      request.input('id', mssql.Int, num);
    }

    let codeJoin = '';
    let codeSelect = 'NULL as fechaCreacionCodigo';
    if (code) {
      request.input('code', mssql.NVarChar, code);
      codeJoin = 'LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_code AS sqc on sqc.cod = @code';
      codeSelect = 'sqc.created_at as fechaCreacionCodigo';
    }

    const userCond = isNum 
      ? '(usr.id_old = @id OR usr.id = @id OR usr.personalId = @str)'
      : 'usr.personalId = @str';

    // Priorización según el origen del ID:
    // - Hasta el ticket 2412 (2026-09-17 20:20) se guardaba id_old (salvo 22289 y 23447).
    // - Desde el ticket 2413 (commit 6b8696b) se guarda usr.id.
    // - Cuando se consulta desde login/iframe (ticketId = 0), Qualitor PHP envía id_old.
    const orderCond = isNum
      ? `(CASE 
            WHEN usr.personalId = @str THEN 1 
            WHEN usr.id = @id AND (@id IN (22289, 23447) OR @ticketId >= 2413) THEN 2
            WHEN usr.id_old = @id THEN 3 
            WHEN usr.id = @id THEN 4 
            ELSE 5 
          END)`
      : '1';

    const result = await request.query(`
      SELECT TOP 1 
        usr.id, usr.id_old, usr.role, usr.fullname, tsqdt.description as documento, 
        usr.personalId as numeroDocumento, usr.personalId,
        tsqc.nombre as ciudad, tsqdep.name as departamento, 
        tsqs.name as stationName, tsqb.name as marca,
        tsqs.address, ${codeSelect}
      FROM FidelissaCRM.dbo.tbl_S_qualitor_user usr
      OUTER APPLY (
        SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_station s
        WHERE s.id_old = usr.stationId OR s.id = usr.stationId
        ORDER BY (CASE WHEN s.id_old = usr.stationId THEN 1 ELSE 2 END)
      ) tsqs
      OUTER APPLY (
        SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_city c
        WHERE c.id_old = tsqs.cityId OR c.id = tsqs.cityId
        ORDER BY (CASE WHEN c.id_old = tsqs.cityId THEN 1 ELSE 2 END)
      ) tsqc
      OUTER APPLY (
        SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_state st
        WHERE st.id_old = tsqc.stateId OR st.id = tsqc.stateId
        ORDER BY (CASE WHEN st.id_old = tsqc.stateId THEN 1 ELSE 2 END)
      ) tsqdep
      OUTER APPLY (
        SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_brand b
        WHERE b.id_old = tsqs.brandId OR b.id = tsqs.brandId
        ORDER BY (CASE WHEN b.id_old = tsqs.brandId THEN 1 ELSE 2 END)
      ) tsqb
      OUTER APPLY (
        SELECT TOP 1 * FROM FidelissaCRM.dbo.tbl_S_qualitor_documentType dt
        WHERE dt.id_old = usr.documentTypeId OR dt.id = usr.documentTypeId
        ORDER BY (CASE WHEN dt.id_old = usr.documentTypeId THEN 1 ELSE 2 END)
      ) tsqdt
      ${codeJoin}
      WHERE ${userCond}
      ORDER BY ${orderCond}
    `);
    return result.recordset[0] || null;
  },

  searchClientUsers: async (queryText: string): Promise<any[]> => {
    const trimmed = String(queryText || '').trim();
    if (trimmed.length < 2) return [];

    const pool = await poolPromise;
    const result = await pool.request()
      .input('exact', mssql.NVarChar(100), trimmed)
      .input('like', mssql.NVarChar(120), `%${trimmed}%`)
      .query(`
        SELECT TOP 20
          usr.id,
          usr.id_old,
          usr.fullname,
          usr.personalId,
          usr.email,
          usr.role,
          tsqdt.description as documento,
          tsqs.name as stationName,
          tsqc.nombre as ciudad,
          tsqdep.name as departamento
        FROM FidelissaCRM.dbo.tbl_S_qualitor_user usr WITH (NOLOCK)
        LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_station tsqs WITH (NOLOCK) ON tsqs.id_old = usr.stationId
        LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_city tsqc WITH (NOLOCK) ON tsqc.id_old = tsqs.cityId
        LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_state tsqdep WITH (NOLOCK) ON tsqdep.id_old = tsqc.stateId
        LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_documentType tsqdt WITH (NOLOCK) ON tsqdt.id_old = usr.documentTypeId
        WHERE usr.role IN (1, 2)
          AND usr.activate = 1
          AND (
            usr.personalId LIKE @like
            OR usr.fullname LIKE @like
            OR usr.email LIKE @like
          )
        ORDER BY
          CASE WHEN usr.personalId = @exact THEN 1 ELSE 2 END,
          usr.fullname ASC
      `);

    return result.recordset.map((u: any) => ({
      ...u,
      fullname: u.fullname ? String(u.fullname).replace(/[\r\n]+/g, ' ').trim() : '',
    }));
  },

  getTicketsExportData: async (filters?: {
    status?: string;
    idCategory?: number;
    startDate?: string;
    endDate?: string;
  }): Promise<any[]> => {
    const pool = await poolPromise;
    const request = pool.request();

    let whereClause = 'WHERE 1=1';

    if (filters?.status) {
      whereClause += ' AND t.status = @status';
      request.input('status', mssql.NVarChar(50), filters.status);
    }
    if (filters?.idCategory) {
      whereClause += ' AND t.idCategory = @idCategory';
      request.input('idCategory', mssql.Int, filters.idCategory);
    }
    if (filters?.startDate) {
      whereClause += ' AND t.created_at >= @startDate';
      request.input('startDate', mssql.DateTime, new Date(filters.startDate));
    }
    if (filters?.endDate) {
      whereClause += ' AND t.created_at <= @endDate';
      request.input('endDate', mssql.DateTime, new Date(filters.endDate));
    }

    const query = `
      SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;
      SELECT 
        t.id,
        c.name as categoria,
        t.description as descripcion,
        t.id as n_pqrs,
        t.created_at as fecha_creacion,
        t.status as estado,
        act.author as usuario_gestiona,
        
        -- Datos de quien reporta (creador del ticket)
        rep_u.personalId as doc_reporta,
        rep_u.fullname as user_reporta,
        COALESCE(rep_ci_old.nombre, rep_ci_id.nombre) as ciudad_reporta,
        COALESCE(rep_st_old.name, rep_st_id.name) as depto_reporta,
        COALESCE(rep_b_old.name, rep_b_id.name) as marca_eds_reporta,
        COALESCE(rep_s_old.name, rep_s_id.name) as nombre_eds_reporta,
        COALESCE(rep_s_old.address, rep_s_id.address) as direccion_eds_reporta,
        
        -- Datos del código
        COALESCE(sqc.created_at, vqc.created_at) as fecha_creacion_codigo,
        t.codigo as codigo,
        vqc.point as valor_codigo,
        vqc.register_date as fecha_registro_codigo,
        
        -- Datos de quien registró el código
        COALESCE(reg_u_old.fullname, reg_u_id.fullname) as user_registro,
        COALESCE(reg_u_old.personalId, reg_u_id.personalId) as doc_registro,
        COALESCE(reg_ci_old.nombre, reg_ci_id.nombre) as ciudad_registro,
        COALESCE(reg_st_old.name, reg_st_id.name) as depto_registro,
        COALESCE(reg_b_old.name, reg_b_id.name) as marca_eds_registro,
        COALESCE(reg_s_old.name, reg_s_id.name) as nombre_eds_registro,
        COALESCE(reg_s_old.address, reg_s_id.address) as direccion_eds_registro,
        
        -- Evidencia del ticket
        att.url as ruta_evidencia,
        
        -- Administrador que creó el ticket en nombre del cliente (si aplica)
        COALESCE(t.createdByName, creator_u.fullname) as creado_por_admin
        
      FROM tbl_S_qualitor_tickets_records t WITH (NOLOCK)
      LEFT JOIN tbl_S_qualitor_tickets_categories c WITH (NOLOCK) ON c.id = t.idCategory
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_user creator_u WITH (NOLOCK) ON creator_u.id = t.createdByUserId
      
      -- Actividad admin más reciente (excluyendo creación inicial para distinguir quién gestionó/cerró)
      OUTER APPLY (
        SELECT TOP 1 author 
        FROM tbl_S_qualitor_tickets_activities a WITH (NOLOCK)
        WHERE a.idTicket = t.id AND a.authorRole IN ('Admin', 'System') AND a.type <> 'creation'
        ORDER BY a.created_at DESC
      ) act

      -- Evidencia del ticket
      OUTER APPLY (
        SELECT TOP 1 url 
        FROM tbl_S_qualitor_tickets_attachments att WITH (NOLOCK)
        WHERE att.idTicket = t.id
        ORDER BY att.id DESC
      ) att

      -- Usuario que reporta (hasta el ticket 2412 se guardaba id_old salvo 22289/23447; desde 2413 se guarda id)
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_user rep_u_id WITH (NOLOCK) ON rep_u_id.id = t.idUser
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_user rep_u_old WITH (NOLOCK) ON rep_u_old.id_old = t.idUser
      CROSS APPLY (
        SELECT
          CASE
            WHEN t.id <= 2412 AND t.idUser NOT IN (22289, 23447) THEN COALESCE(rep_u_old.personalId, rep_u_id.personalId)
            ELSE COALESCE(rep_u_id.personalId, rep_u_old.personalId)
          END AS personalId,
          CASE
            WHEN t.id <= 2412 AND t.idUser NOT IN (22289, 23447) THEN COALESCE(rep_u_old.fullname, rep_u_id.fullname)
            ELSE COALESCE(rep_u_id.fullname, rep_u_old.fullname)
          END AS fullname,
          CASE
            WHEN t.id <= 2412 AND t.idUser NOT IN (22289, 23447) THEN COALESCE(rep_u_old.stationId, rep_u_id.stationId)
            ELSE COALESCE(rep_u_id.stationId, rep_u_old.stationId)
          END AS stationId
      ) rep_u

      -- Estación del usuario que reporta
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_station rep_s_old WITH (NOLOCK) ON rep_s_old.id_old = rep_u.stationId
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_station rep_s_id WITH (NOLOCK) ON rep_s_id.id = rep_u.stationId AND rep_s_old.id IS NULL

      -- Ciudad de la estación que reporta
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_city rep_ci_old WITH (NOLOCK) ON rep_ci_old.id_old = COALESCE(rep_s_old.cityId, rep_s_id.cityId)
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_city rep_ci_id WITH (NOLOCK) ON rep_ci_id.id = COALESCE(rep_s_old.cityId, rep_s_id.cityId) AND rep_ci_old.id IS NULL

      -- Departamento de la ciudad que reporta
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_state rep_st_old WITH (NOLOCK) ON rep_st_old.id_old = COALESCE(rep_ci_old.stateId, rep_ci_id.stateId)
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_state rep_st_id WITH (NOLOCK) ON rep_st_id.id = COALESCE(rep_ci_old.stateId, rep_ci_id.stateId) AND rep_st_old.id IS NULL

      -- Marca de la estación que reporta
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_brand rep_b_old WITH (NOLOCK) ON rep_b_old.id_old = COALESCE(rep_s_old.brandId, rep_s_id.brandId)
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_brand rep_b_id WITH (NOLOCK) ON rep_b_id.id = COALESCE(rep_s_old.brandId, rep_s_id.brandId) AND rep_b_old.id IS NULL

      -- Código
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_code sqc WITH (NOLOCK) ON sqc.cod = t.codigo
      LEFT JOIN FidelissaCRM.dbo.vw_qualitor_code vqc WITH (NOLOCK) ON vqc.cod = t.codigo

      -- Usuario que registró el código
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_user reg_u_old WITH (NOLOCK) ON reg_u_old.id_old = vqc.user_id_register
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_user reg_u_id WITH (NOLOCK) ON reg_u_id.id = vqc.user_id_register AND reg_u_old.id IS NULL

      -- Estación del usuario que registró
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_station reg_s_old WITH (NOLOCK) ON reg_s_old.id_old = COALESCE(reg_u_old.stationId, reg_u_id.stationId)
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_station reg_s_id WITH (NOLOCK) ON reg_s_id.id = COALESCE(reg_u_old.stationId, reg_u_id.stationId) AND reg_s_old.id IS NULL

      -- Ciudad de la estación que registró
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_city reg_ci_old WITH (NOLOCK) ON reg_ci_old.id_old = COALESCE(reg_s_old.cityId, reg_s_id.cityId)
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_city reg_ci_id WITH (NOLOCK) ON reg_ci_id.id = COALESCE(reg_s_old.cityId, reg_s_id.cityId) AND reg_ci_old.id IS NULL

      -- Departamento que registró
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_state reg_st_old WITH (NOLOCK) ON reg_st_old.id_old = COALESCE(reg_ci_old.stateId, reg_ci_id.stateId)
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_state reg_st_id WITH (NOLOCK) ON reg_st_id.id = COALESCE(reg_ci_old.stateId, reg_ci_id.stateId) AND reg_st_old.id IS NULL

      -- Marca que registró
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_brand reg_b_old WITH (NOLOCK) ON reg_b_old.id_old = COALESCE(reg_s_old.brandId, reg_s_id.brandId)
      LEFT JOIN FidelissaCRM.dbo.tbl_S_qualitor_brand reg_b_id WITH (NOLOCK) ON reg_b_id.id = COALESCE(reg_s_old.brandId, reg_s_id.brandId) AND reg_b_old.id IS NULL

      ${whereClause}
      ORDER BY t.id DESC
    `;

    const result = await request.query(query);
    return result.recordset;
  }
};


