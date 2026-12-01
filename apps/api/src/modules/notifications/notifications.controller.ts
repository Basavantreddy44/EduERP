import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import type { z } from 'zod';
import { PERMISSIONS, PutPreferenceInput, PutTemplateInput, notificationsQuerySchema, putPreferenceSchema, putTemplateSchema } from '@eduerp/shared';
import { Auth, Client, ClientInfo, RequirePermission, TenantMember } from '../../common/decorators';
import type { AuthContext } from '../../common/auth-context';
import { zod } from '../../common/zod.pipe';
import { NotificationsService } from './notifications.service';

/** The signed-in user's own inbox and preferences in the current institution. */
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @TenantMember()
  @Get()
  inbox(@Query(zod(notificationsQuerySchema)) q: z.infer<typeof notificationsQuerySchema>, @Auth() auth: AuthContext) {
    return this.notifications.inbox(auth, q.unreadOnly === 'true', q.limit);
  }

  @TenantMember()
  @Post('read-all')
  markAllRead(@Auth() auth: AuthContext) {
    return this.notifications.markAllRead(auth);
  }

  @TenantMember()
  @Get('preferences')
  preferences(@Auth() auth: AuthContext) {
    return this.notifications.preferences(auth);
  }

  @TenantMember()
  @Put('preferences')
  setPreference(@Body(zod(putPreferenceSchema)) body: PutPreferenceInput, @Auth() auth: AuthContext) {
    return this.notifications.setPreference(body, auth);
  }

  // ───── Message templates (Phase 23A): the school's own wording ─────

  @RequirePermission(PERMISSIONS.ORG_SETTINGS_READ)
  @Get('templates')
  templates(@Auth() auth: AuthContext) {
    return this.notifications.templates(auth);
  }

  @RequirePermission(PERMISSIONS.ORG_SETTINGS_UPDATE)
  @Put('templates/:eventCode/:channel/:language')
  putTemplate(@Param('eventCode') eventCode: string, @Param('channel') channel: string, @Param('language') language: string, @Body(zod(putTemplateSchema)) body: PutTemplateInput, @Auth() auth: AuthContext, @Client() client: ClientInfo) {
    return this.notifications.putTemplate(eventCode, channel, language, body, auth, client);
  }

  @RequirePermission(PERMISSIONS.ORG_SETTINGS_UPDATE)
  @Post('templates/:eventCode/:channel/:language/reset')
  @HttpCode(200)
  resetTemplate(@Param('eventCode') eventCode: string, @Param('channel') channel: string, @Param('language') language: string, @Auth() auth: AuthContext, @Client() client: ClientInfo) {
    return this.notifications.resetTemplate(eventCode, channel, language, auth, client);
  }

  @TenantMember()
  @Post(':id/read')
  markRead(@Param('id', ParseUUIDPipe) id: string, @Auth() auth: AuthContext) {
    return this.notifications.markRead(id, auth);
  }
}
