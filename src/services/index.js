const users = require('./users/users.service.js');
const conseillers = require('./conseillers/conseillers.service.js');

module.exports = function(app) {
  app.configure(users);
  app.configure(conseillers);
};
