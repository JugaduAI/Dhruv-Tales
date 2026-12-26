import adminHandler from '../_handlers/session-admin.js';
import heartbeatHandler from '../_handlers/session-heartbeat.js';
import logoutHandler from '../_handlers/session-logout.js';
import registerHandler from '../_handlers/session-register.js';
import statusHandler from '../_handlers/session-status.js';
import { createDomainDispatcher } from '../_lib/actionDispatch.js';

export default createDomainDispatcher('session', {
  admin: adminHandler,
  heartbeat: heartbeatHandler,
  logout: logoutHandler,
  register: registerHandler,
  status: statusHandler,
});
