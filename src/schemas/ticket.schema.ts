import { z } from 'zod';

export const ticketStatusEnum = z.enum(['Open', 'In Progress', 'Resolved', 'Closed']);
export const ticketPriorityEnum = z.enum(['Low', 'Medium', 'High']);

export const createTicketSchema = z.object({
  idUser: z.coerce.number().positive(),
  idCategory: z.coerce.number().positive(),
  title: z.string().min(3, 'El título debe tener al menos 3 caracteres').max(100),
  description: z.string().min(5, 'La descripción debe tener al menos 5 caracteres').max(1000),
  priority: ticketPriorityEnum.default('Medium'),
  evidence: z.union([z.string(), z.any()]).optional(), // Can be base64 string or file object
  codigo: z.string().optional().nullable().or(z.literal('')),
  createdByUserId: z.coerce.number().positive().optional().nullable(),
  createdByName: z.string().max(150).optional().nullable(),
});

export const updateTicketStatusSchema = z.object({
  status: ticketStatusEnum.optional(),
  idCategory: z.coerce.number().positive().optional(),
  author: z.string().min(1),
  authorRole: z.enum(['User', 'Admin', 'System']).default('Admin'),
}).refine((data) => data.status !== undefined || data.idCategory !== undefined, {
  message: 'Debe especificar al menos status o idCategory',
});

export const bulkCloseTicketsSchema = z.object({
  ticketIds: z
    .array(z.coerce.number().int().positive())
    .min(1, 'Debes seleccionar al menos un ticket')
    .max(500, 'Máximo 500 tickets por cierre masivo'),
  observations: z
    .string()
    .trim()
    .min(5, 'Las observaciones deben tener al menos 5 caracteres')
    .max(2000, 'Las observaciones no pueden exceder los 2000 caracteres'),
  author: z.string().trim().min(1, 'El usuario que realiza el cierre es requerido').max(150),
  authorRole: z.enum(['User', 'Admin', 'System']).default('Admin'),
});

export const bulkCloseExcelItemSchema = z.object({
  ticketId: z.coerce.number().int().positive(),
  status: ticketStatusEnum.default('Closed'),
  observations: z
    .string()
    .trim()
    .min(1, 'La observación es requerida')
    .max(2000, 'La observación no puede exceder los 2000 caracteres'),
  author: z
    .string()
    .trim()
    .min(1, 'El usuario que cierra es requerido')
    .max(150, 'El nombre del usuario no puede exceder 150 caracteres'),
});

export const bulkCloseExcelSchema = z.object({
  items: z
    .array(bulkCloseExcelItemSchema)
    .min(1, 'Debes enviar al menos un registro')
    .max(200, 'Máximo 200 registros por lote'),
});

export const createActivitySchema = z.object({
  type: z.enum(['message', 'status_change', 'category_change', 'creation']).default('message'),
  author: z.string().min(1, 'El autor es requerido').max(150),
  authorRole: z.enum(['User', 'Admin', 'System']).default('User'),
  content: z.string().min(1, 'El contenido es requerido'),
  statusBadge: z.string().optional(),
});

export const queryTicketsSchema = z.object({
  status: ticketStatusEnum.optional(),
  uid: z.string().optional(),
  idUser: z.union([z.coerce.number().positive(), z.string().min(1)]).optional(),
});

export const getCodeInfoSchema = z.object({
  code: z.string().min(1, 'El código es requerido')
});

export const getUserInfoSchema = z.object({
  id: z.union([z.coerce.number().positive(), z.string().min(1)])
});

export const exportTicketsQuerySchema = z.object({
  status: ticketStatusEnum.optional(),
  idCategory: z.coerce.number().positive().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
});

export type CreateTicketInput = z.infer<typeof createTicketSchema>;
export type UpdateTicketStatusInput = z.infer<typeof updateTicketStatusSchema>;
export type BulkCloseTicketsInput = z.infer<typeof bulkCloseTicketsSchema>;
export type BulkCloseExcelItemInput = z.infer<typeof bulkCloseExcelItemSchema>;
export type BulkCloseExcelInput = z.infer<typeof bulkCloseExcelSchema>;
export type CreateActivityInput = z.infer<typeof createActivitySchema>;
export type QueryTicketsInput = z.infer<typeof queryTicketsSchema>;
export type ExportTicketsQueryInput = z.infer<typeof exportTicketsQuerySchema>;
export type GetCodeInfoInput = z.infer<typeof getCodeInfoSchema>;
export type GetUserInfoInput = z.infer<typeof getUserInfoSchema>;


