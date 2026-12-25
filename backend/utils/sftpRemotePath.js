const path = require('path');

const validateRemoteName = (value) => {
  const name = String(value || '');
  if (
    !name
    || name.length > 255
    || name === '.'
    || name === '..'
    || /[\\/\0-\x1f\x7f]/.test(name)
  ) {
    throw new Error('Enter a valid remote file or folder name.');
  }
  return name;
};

const resolveUnderRoot = (rootPath, requestedPath = '') => {
  const root = path.posix.normalize(String(rootPath || ''));
  const requested = String(requestedPath || root);
  if (!root.startsWith('/') || root.includes('\\') || /[\0-\x1f\x7f]/.test(root)) {
    throw new Error('The configured SFTP root directory is invalid.');
  }
  if (requested.includes('\\') || /[\0-\x1f\x7f]/.test(requested)) {
    throw new Error('The requested remote path is invalid.');
  }

  const target = path.posix.normalize(
    path.posix.isAbsolute(requested) ? requested : path.posix.join(root, requested),
  );
  if (target !== root && !target.startsWith(`${root}/`)) {
    throw new Error('The requested path is outside the configured SFTP root.');
  }
  return target;
};

module.exports = { resolveUnderRoot, validateRemoteName };
