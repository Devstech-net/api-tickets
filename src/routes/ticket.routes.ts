import { Router, Request, Response } from 'express';
import multer from 'multer';
import { ticketService } from '../services/ticket.service';
import {
  createTicketSchema,
  updateTicketStatusSchema,
  bulkCloseTicketsSchema,
  bulkCloseExcelSchema,
  createActivitySchema,
  queryTicketsSchema,
  exportTicketsQuerySchema,
  getCodeInfoSchema,
  getUserInfoSchema,
} from '../schemas/ticket.schema';





const router: Router = Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit
  },
  fileFilter: (_req, file, cb) => {
    const isImageMime = file.mimetype.startsWith('image/');
    const isImageExt = /\.(jpg|jpeg|png|gif|webp|heic|heif)$/i.test(file.originalname || '');
    if (isImageMime || isImageExt) {
      cb(null, true);
    } else {
      cb(new Error('Solo se permiten archivos de imagen'));
    }
  }
});



/** Helper para extraer param como string o number */
const paramAsString = (param: string | string[]): string =>
  Array.isArray(param) ? param[0] : param;

/**
 * GET /api/tickets/categories
 * Listar categorías disponibles
 */
router.get('/categories', async (_req: Request, res: Response): Promise<void> => {
  try {
    const categories = await ticketService.getAllCategories();
    res.json(categories);
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener categorías' });
  }
});

/**
 * POST /api/tickets/bulk-close
 * Cerrar múltiples tickets masivamente con observaciones, autor y hora
 */
router.post('/bulk-close', async (req: Request, res: Response): Promise<void> => {
  const result = bulkCloseTicketsSchema.safeParse(req.body);

  if (!result.success) {
    res.status(400).json({ error: 'Datos inválidos para cierre masivo', details: result.error.format() });
    return;
  }

  try {
    const summary = await ticketService.bulkCloseTickets({
      ticketIds: result.data.ticketIds,
      observations: result.data.observations,
      author: result.data.author,
      authorRole: result.data.authorRole,
    });
    res.json(summary);
  } catch (error: any) {
    console.error('Error in bulk close tickets:', error);
    const statusCode = error?.statusCode || 500;
    res.status(statusCode).json({ error: error?.message || 'Error al realizar el cierre masivo' });
  }
});

/**
 * POST /api/tickets/bulk-close-excel
 * Cerrar múltiples tickets desde Excel con observación, estatus y autor por fila.
 * Crea automáticamente el usuario autor si no existe en la plataforma.
 */
router.post('/bulk-close-excel', async (req: Request, res: Response): Promise<void> => {
  const result = bulkCloseExcelSchema.safeParse(req.body);

  if (!result.success) {
    res.status(400).json({ error: 'Datos inválidos en el lote de Excel', details: result.error.format() });
    return;
  }

  try {
    const summary = await ticketService.bulkCloseFromExcel(result.data.items);
    res.json(summary);
  } catch (error: any) {
    console.error('Error in bulk close from Excel:', error);
    const statusCode = error?.statusCode || 500;
    res.status(statusCode).json({ error: error?.message || 'Error al procesar el lote de cierre masivo por Excel' });
  }
});

/**
 * POST /api/tickets
 * Crear un nuevo ticket
 */
router.post('/', async (req: Request, res: Response): Promise<void> => {
  const result = createTicketSchema.safeParse(req.body);

  if (!result.success) {
    res.status(400).json({ error: 'Datos inválidos', details: result.error.format() });
    return;
  }

  try {
    const ticket = await ticketService.createTicket(result.data);
    res.status(201).json(ticket);
  } catch (error: any) {
    console.error('Error creating ticket:', error);
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({ error: error.message || 'Error al crear el ticket', message: error.message });
  }
});

/**
 * POST /api/tickets/:id/attachments
 * Registrar evidencia para un ticket existente
 */
router.post('/:id/attachments', (req: Request, res: Response, next) => {
  upload.single('file')(req, res, (err: any) => {
    if (err) {
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        res.status(400).json({ error: 'La imagen excede el tamaño máximo permitido (10 MB)' });
        return;
      }
      res.status(400).json({ error: err.message || 'Archivo de imagen inválido' });
      return;
    }
    next();
  });
}, async (req: Request, res: Response): Promise<void> => {
  const id = parseInt(paramAsString(req.params.id), 10);
  const file = req.file;

  if (isNaN(id) || id <= 0) {
    res.status(400).json({ error: 'ID de ticket inválido' });
    return;
  }

  if (!file) {
    res.status(400).json({ error: 'El archivo de imagen es requerido' });
    return;
  }

  try {
    const attachment = await ticketService.addAttachment(id, file);
    res.status(201).json(attachment);
  } catch (error: any) {
    console.error('Error registering attachment:', error);
    res.status(500).json({ error: 'Error al registrar la evidencia', message: error.message });
  }
});

/**
 * GET /api/tickets
 * Listar tickets, filtrar por status o uid
 */
router.get('/', async (req: Request, res: Response): Promise<void> => {
  const query = queryTicketsSchema.safeParse(req.query);

  if (!query.success) {
    res.status(400).json({ error: 'Query inválido', details: query.error.format() });
    return;
  }

  try {
    const tickets = await ticketService.getTickets(query.data.status, query.data.uid, query.data.idUser);
    res.json({ total: tickets.length, tickets });
  } catch (error) {
    res.status(500).json({ error: 'Error al listar tickets' });
  }
});

/**
 * GET /api/tickets/code/:code
 * Obtener información de un código
 */
router.get('/code/:code', async (req: Request, res: Response): Promise<void> => {
  const result = getCodeInfoSchema.safeParse({ code: req.params.code });

  if (!result.success) {
    res.status(400).json({ error: 'Código inválido', details: result.error.format() });
    return;
  }

  try {
    const codeInfo = await ticketService.getCodeInfo(result.data.code);
    if (!codeInfo) {
      res.status(404).json({ error: 'Código no encontrado' });
      return;
    }
    res.json(codeInfo);
  } catch (error: any) {
    console.error('Error fetching code info:', error);
    res.status(500).json({ error: 'Error al obtener la información del código', message: error.message });
  }
});

/**
 * GET /api/tickets/users/search?q=...
 * Buscar usuarios clientes (islero/admin EDS) por documento, nombre o correo para asignar tickets desde backoffice
 */
router.get('/users/search', async (req: Request, res: Response): Promise<void> => {
  const q = req.query.q ? String(req.query.q).trim() : '';
  if (q.length < 2) {
    res.json([]);
    return;
  }

  try {
    const users = await ticketService.searchClientUsers(q);
    res.json(users);
  } catch (error: any) {
    console.error('Error searching client users:', error);
    res.status(500).json({ error: 'Error al buscar usuarios', message: error.message });
  }
});

/**
 * GET /api/tickets/user/:id
 * Obtener información de un usuario
 */
router.get('/user/:id', async (req: Request, res: Response): Promise<void> => {
  const result = getUserInfoSchema.safeParse({ id: req.params.id });

  if (!result.success) {
    res.status(400).json({ error: 'ID de usuario inválido', details: result.error.format() });
    return;
  }

  try {
    const code = req.query.code ? String(req.query.code) : undefined;
    const ticketId = req.query.ticketId ? Number(req.query.ticketId) : undefined;
    const userInfo = await ticketService.getUserInfo(result.data.id, code, ticketId);
    if (!userInfo) {
      res.status(404).json({ error: 'Usuario no encontrado' });
      return;
    }
    res.json(userInfo);
  } catch (error: any) {
    console.error('Error fetching user info:', error);
    res.status(500).json({ error: 'Error al obtener la información del usuario', message: error.message });
  }
});

/**
 * GET /api/tickets/export
 * Obtener listado de tickets con la estructura del layout de PQRs para exportación / descarga Excel
 */
router.get('/export', async (req: Request, res: Response): Promise<void> => {
  const query = exportTicketsQuerySchema.safeParse(req.query);

  if (!query.success) {
    res.status(400).json({ error: 'Parámetros de consulta inválidos', details: query.error.format() });
    return;
  }

  try {
    const data = await ticketService.getTicketsExportData(query.data);
    res.json({
      total: data.length,
      data
    });
  } catch (error: any) {
    console.error('Error al exportar tickets:', error);
    res.status(500).json({ error: 'Error al exportar tickets', message: error.message });
  }
});

/**
 * GET /api/tickets/:id
 * Obtener detalle de un ticket
 */

router.get('/:id', async (req: Request, res: Response): Promise<void> => {
  const idStr = paramAsString(req.params.id);

  try {
    let ticket;
    if (isNaN(Number(idStr))) {
      ticket = await ticketService.getTicketByUid(idStr);
    } else {
      ticket = await ticketService.getTicketById(Number(idStr));
    }

    if (!ticket) {
      res.status(404).json({ error: 'Ticket no encontrado' });
      return;
    }

    const activities = await ticketService.getActivitiesByTicketId(ticket.id);
    res.json({ ...ticket, activities });
  } catch (error) {
    res.status(500).json({ error: 'Error al obtener detalle del ticket' });
  }
});

/**
 * PATCH /api/tickets/:id
 * Actualizar el estatus y/o la tipificación (categoría) de un ticket
 */
router.patch('/:id', async (req: Request, res: Response): Promise<void> => {
  const id = parseInt(paramAsString(req.params.id), 10);
  const result = updateTicketStatusSchema.safeParse(req.body);

  if (!result.success) {
    res.status(400).json({ error: 'Datos inválidos', details: result.error.format() });
    return;
  }

  try {
    const updated = await ticketService.updateTicket(id, {
      status: result.data.status,
      idCategory: result.data.idCategory,
      author: result.data.author,
      authorRole: result.data.authorRole,
    });

    if (!updated) {
      res.status(404).json({ error: 'Ticket no encontrado' });
      return;
    }

    const activities = await ticketService.getActivitiesByTicketId(updated.id);
    res.json({ ...updated, activities });
  } catch (error: any) {
    const statusCode = error?.statusCode || 500;
    res.status(statusCode).json({ error: error?.message || 'Error al actualizar el ticket' });
  }
});

/**
 * DELETE /api/tickets/:id
 * Eliminar ticket (e.g. rollback si falla la evidencia o cancelación)
 */
router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
  const id = parseInt(paramAsString(req.params.id), 10);
  if (isNaN(id)) {
    res.status(400).json({ error: 'ID de ticket inválido' });
    return;
  }

  try {
    await ticketService.deleteTicket(id);
    res.json({ message: 'Ticket eliminado correctamente' });
  } catch (error: any) {
    console.error('Error deleting ticket:', error);
    res.status(500).json({ error: 'Error al eliminar ticket', message: error.message });
  }
});

/**
 * POST /api/tickets/:id/comments
 */
router.post('/:id/comments', async (req: Request, res: Response): Promise<void> => {
  const id = parseInt(paramAsString(req.params.id), 10);
  const result = createActivitySchema.safeParse(req.body);

  if (!result.success) {
    res.status(400).json({ error: 'Datos inválidos', details: result.error.format() });
    return;
  }

  try {
    const activity = await ticketService.addActivity({
      ...result.data,
      idTicket: id
    });
    res.status(201).json(activity);
  } catch (error) {
    res.status(500).json({ error: 'Error al añadir comentario' });
  }
});

export default router; 
