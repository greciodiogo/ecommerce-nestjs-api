import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { from, Observable } from 'rxjs';
import { switchMap, tap } from 'rxjs/operators';
import { OperationLogsService } from './operation-logs.service';

/**
 * Tabelas de onde se lê o estado anterior (antes → depois) em alterações e eliminações.
 * Lista fechada: o nome da tabela nunca vem do pedido.
 */
const BEFORE_TABLES: Record<string, string> = {
  products: 'products',
  orders: 'orders',
  users: 'users',
  categories: 'categories',
  promotions: 'promotions',
  address: 'addresses',
  shops: 'shops',
  settings: 'settings',
  faqs: 'faqs',
  returns: 'returns',
  banners: 'banners',
  'splash-screens': 'splash_screens',
  'attribute-types': 'attribute_types',
  'delivery-settings': 'delivery_settings',
  'search-tags': 'search_tags',
  pages: 'pages',
  'payment-methods': 'payment_methods',
  'delivery-methods': 'delivery_methods',
};

/** Campos que identificam o registo apagado (para "Apagou «X»"). */
const SUMMARY_KEYS = ['name', 'title', 'shopName', 'email', 'firstName', 'lastName', 'order_number', 'status', 'question', 'key', 'price', 'stock'];

/** Campos que nunca podem ficar gravados no registo de operações. */
const SECRET_KEYS = /^(password|newPassword|currentPassword|oldPassword|confirmPassword|passwordConfirmation|token|accessToken|refreshToken|idToken|secret|clientSecret|apiKey|otp)$/i;

/** Cópia do objeto com os campos secretos substituídos por '***' (recursivo). */
export function redactSecrets(value: any, depth = 0): any {
  if (value === null || typeof value !== 'object' || depth > 6) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactSecrets(v, depth + 1));
  }
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEYS.test(k) ? '***' : redactSecrets(v, depth + 1);
  }
  return out;
}

@Injectable()
export class OperationLogInterceptor implements NestInterceptor {
  constructor(
    private readonly operationLogsService: OperationLogsService,
    @InjectDataSource() private readonly db: DataSource,
  ) {}

  /**
   * Estado anterior só dos campos que o pedido vai mudar (ou um resumo, se for eliminação).
   * Falhas aqui nunca bloqueiam o pedido.
   */
  private async loadBefore(entity: string, entityId: string | undefined, action: string, body: any): Promise<Record<string, any> | undefined> {
    const table = BEFORE_TABLES[(entity || '').toLowerCase()];
    if (!table || !entityId || !/^\d+$/.test(String(entityId)) || (action !== 'update' && action !== 'delete')) {
      return undefined;
    }
    try {
      const rows = await this.db.query(`SELECT * FROM "${table}" WHERE id = $1`, [Number(entityId)]);
      const row = rows?.[0];
      if (!row) return undefined;
      const keys =
        action === 'update' && body && typeof body === 'object' && Object.keys(body).length
          ? Object.keys(body)
          : SUMMARY_KEYS;
      const before: Record<string, any> = {};
      for (const k of keys) {
        if (k in row && !SECRET_KEYS.test(k)) before[k] = row[k];
      }
      return Object.keys(before).length ? before : undefined;
    } catch {
      return undefined;
    }
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    const method = request.method;
    const entity = this.extractEntityFromPath(request.path);
    const entityId = request.params?.id || undefined;
    const action = this.mapMethodToAction(method);

    // Exclude ProductPhotosController.addProductPhoto
    const controller = context.getClass().name;
    const handler = context.getHandler().name;
    if (controller === 'ProductPhotosController' && handler === 'addProductPhoto') {
      return next.handle();
    }

    if (!user || !action || !entity) {
      return next.handle();
    }

    return from(this.loadBefore(entity, entityId, action, request.body)).pipe(
      switchMap((before) =>
        next.handle().pipe(
          tap(async (result) => {
            await this.operationLogsService.logOperation({
              userId: user.id,
              action,
              entity,
              entityId: entityId ? entityId.toString() : undefined,
              details: {
                body: redactSecrets(request.body),
                params: request.params,
                result: redactSecrets(result),
                ...(before ? { before: redactSecrets(before) } : {}),
              },
            });
          }),
        ),
      ),
    );
  }

  private mapMethodToAction(method: string): string | null {
    switch (method) {
      case 'POST':
        return 'create';
      case 'PUT':
      case 'PATCH':
        return 'update';
      case 'DELETE':
        return 'delete';
      default:
        return null;
    }
  }

  private extractEntityFromPath(path: string): string | null {
    // Example: /shops/123 -> shops
    const match = path.match(/^\/?([a-zA-Z0-9\-_]+)/);
    return match ? match[1].charAt(0).toUpperCase() + match[1].slice(1) : null;
  }
} 