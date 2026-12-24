const { authenticate } = require('@feathersjs/authentication').hooks;
const checkPermissions = require('feathers-permissions');
const { disallowExternal } = require('../../common/utils/feathers.utils');
const { Forbidden } = require('@feathersjs/errors');

const {
  hashPassword, protect
} = require('@feathersjs/authentication-local').hooks;

// protect : https://github.com/feathersjs-ecosystem/feathers-authentication-hooks / https://github.com/feathersjs-ecosystem/feathers-permissions
module.exports = {
  before: {
    all: [],
    find: [disallowExternal],
    get: [
      authenticate('jwt'),
      checkPermissions({
        roles: ['candidat', 'conseiller'],
        field: 'roles',
      }),
      async context => {
        if (context.params.provider && context.id.toString() !== context.params.user?._id?.toString()) {
          throw new Forbidden('Vous n\'avez pas l\'autorisation');
        }
      }
    ],
    create: [disallowExternal, hashPassword('password')],
    update: [disallowExternal, hashPassword('password')],
    patch: [disallowExternal, hashPassword('password')],
    remove: [disallowExternal]
  },

  after: {
    all: [
      // Make sure the password field is never sent to the client
      // Always must be the last hook
      protect('password')
    ],
    find: [],
    get: [],
    create: [],
    update: [],
    patch: [],
    remove: []
  },

  error: {
    all: [],
    find: [],
    get: [],
    create: [],
    update: [],
    patch: [],
    remove: []
  }
};
