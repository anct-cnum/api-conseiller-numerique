const { authenticate } = require('@feathersjs/authentication').hooks;
const { Forbidden } = require('@feathersjs/errors');
const checkPermissions = require('feathers-permissions');
const { disallowExternal } = require('../../common/utils/feathers.utils');

const CHAMPS_CONSEILLER_EXPOSES = ['_id', 'idPG', 'nom', 'prenom', 'email', 'emailPro', 'telephone',
  'dateDisponibilite', 'disponible', 'statut', 'sexe'];

module.exports = {
  before: {
    all: [
      authenticate('jwt'),
      checkPermissions({
        roles: ['candidat', 'conseiller'],
        field: 'roles',
      })
    ],
    find: [disallowExternal],
    get: [
      async context => {
        if (!context.params.user) {
          throw new Forbidden('Vous n\'avez pas l\'autorisation');
        }
        if (context.id.toString() !== context.params.user.entity?.oid?.toString()) {
          throw new Forbidden('Vous n\'avez pas l\'autorisation');
        }
      }
    ],
    create: [disallowExternal],
    update: [disallowExternal],
    patch: [disallowExternal],
    remove: [disallowExternal]
  },

  after: {
    all: [],
    find: [],
    get: [
      context => {
        if (context.params.provider && context.result) {
          const conseiller = context.result;
          const resultat = Object.fromEntries(
            CHAMPS_CONSEILLER_EXPOSES.filter(champ => champ in conseiller).map(champ => [champ, conseiller[champ]])
          );
          if (conseiller.cv) {
            resultat.cv = { file: conseiller.cv.file, extension: conseiller.cv.extension };
          }
          context.result = resultat;
        }
        return context;
      }
    ],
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
