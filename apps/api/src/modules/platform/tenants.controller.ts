import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ChangeAdminEmailInput, ChangeEditionInput, EditionCode, changeAdminEmailSchema, changeEditionSchema, createTenantSchema, editionSchema, updateTenantStatusSchema, CreateTenantInput } from '@eduerp/shared';
import { Auth, Client, ClientInfo, PlatformRoute } from '../../common/decorators';
import type { AuthContext } from '../../common/auth-context';
import { zod } from '../../common/zod.pipe';
import { TenantsService } from './tenants.service';

@Controller('platform/tenants')
export class TenantsController {
  constructor(private readonly tenants: TenantsService) {}

  @PlatformRoute('SUPER_ADMIN', 'SUPPORT')
  @Get()
  list(@Query(zod(z.object({ edition: editionSchema.optional() }))) q: { edition?: EditionCode }) {
    return this.tenants.list(q.edition);
  }

  @PlatformRoute('SUPER_ADMIN', 'SUPPORT')
  @Get(':id/edition-preview')
  editionPreview(@Param('id', ParseUUIDPipe) id: string, @Query(zod(z.object({ edition: editionSchema }))) q: { edition: EditionCode }) {
    return this.tenants.editionPreview(id, q.edition);
  }

  @PlatformRoute('SUPER_ADMIN')
  @Patch(':id/edition')
  changeEdition(@Param('id', ParseUUIDPipe) id: string, @Body(zod(changeEditionSchema)) body: ChangeEditionInput, @Auth() auth: AuthContext, @Client() client: ClientInfo) {
    return this.tenants.changeEdition(id, body, auth, client);
  }

  @PlatformRoute('SUPER_ADMIN')
  @Post()
  create(@Body(zod(createTenantSchema)) body: CreateTenantInput, @Auth() auth: AuthContext, @Client() client: ClientInfo) {
    return this.tenants.create(body, auth, client);
  }

  // ───── School administrators (Phase 23A): support without ever seeing a password ─────

  @PlatformRoute('SUPER_ADMIN', 'SUPPORT')
  @Get(':id/admins')
  admins(@Param('id', ParseUUIDPipe) id: string) {
    return this.tenants.admins(id);
  }

  @PlatformRoute('SUPER_ADMIN')
  @Post(':id/admins/:userId/password-link')
  @HttpCode(200)
  adminPasswordLink(@Param('id', ParseUUIDPipe) id: string, @Param('userId', ParseUUIDPipe) userId: string, @Auth() auth: AuthContext, @Client() client: ClientInfo) {
    return this.tenants.adminPasswordLink(id, userId, auth, client);
  }

  @PlatformRoute('SUPER_ADMIN')
  @Patch(':id/admins/:userId/email')
  changeAdminEmail(@Param('id', ParseUUIDPipe) id: string, @Param('userId', ParseUUIDPipe) userId: string, @Body(zod(changeAdminEmailSchema)) body: ChangeAdminEmailInput, @Auth() auth: AuthContext, @Client() client: ClientInfo) {
    return this.tenants.changeAdminEmail(id, userId, body, auth, client);
  }

  @PlatformRoute('SUPER_ADMIN')
  @Patch(':id/status')
  setStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body(zod(updateTenantStatusSchema)) body: { status: string; reason: string },
    @Auth() auth: AuthContext,
    @Client() client: ClientInfo,
  ) {
    return this.tenants.setStatus(id, body.status, body.reason, auth, client);
  }
}
