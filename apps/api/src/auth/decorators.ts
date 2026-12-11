import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'hw:isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);
export const SESSION_OK = 'hw:sessionOk';
/** Endpoint may be called by a run-scoped session identity (internal MCP). */
export const SessionAllowed = () => SetMetadata(SESSION_OK, true);

export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  return ctx.switchToHttp().getRequest().user;
});
