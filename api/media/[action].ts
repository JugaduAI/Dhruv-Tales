import authorizeHandler from '../_handlers/media-authorize.js';
import importFolderHandler from '../_handlers/media-import-folder.js';
import proxyHandler from '../_handlers/media-proxy.js';
import proxyTokenHandler from '../_handlers/media-proxy-token.js';
import streamHandler from '../_handlers/media-stream.js';
import uploadCoverHandler from '../_handlers/media-upload-cover.js';
import { createDomainDispatcher } from '../_lib/actionDispatch.js';

export default createDomainDispatcher('media', {
  authorize: authorizeHandler,
  'import-folder': importFolderHandler,
  proxy: proxyHandler,
  'proxy-token': proxyTokenHandler,
  stream: streamHandler,
  'upload-cover': uploadCoverHandler,
});
