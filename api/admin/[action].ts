import analyticsHandler from '../_handlers/admin-analytics.js';
import cmsHandler from '../_handlers/admin-cms.js';
import { createDomainDispatcher } from '../_lib/actionDispatch.js';

export default createDomainDispatcher('admin', {
  analytics: analyticsHandler,
  cms: cmsHandler,
});
