import authorizeHandler from '../_handlers/media-authorize.js';
import proxyHandler from '../_handlers/media-proxy.js';
import proxyTokenHandler from '../_handlers/media-proxy-token.js';
import uploadCoverHandler from '../_handlers/media-upload-cover.js';
import { createDomainDispatcher } from '../_lib/actionDispatch.js';

export default createDomainDispatcher('media', {
  authorize: authorizeHandler,
  proxy: proxyHandler,
  'proxy-token': proxyTokenHandler,
  'upload-cover': uploadCoverHandler,
});
