import browseHandler from '../_handlers/drive-browse.js';
import resolvePathHandler from '../_handlers/drive-resolve-path.js';
import { createDomainDispatcher } from '../_lib/actionDispatch.js';

export default createDomainDispatcher('drive', {
  browse: browseHandler,
  'resolve-path': resolvePathHandler,
});
