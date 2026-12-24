const { ObjectId } = require('mongodb');
const userAuthenticationRepository = db => async userId => await db.collection('users').findOne({ _id: new ObjectId(userId) });

module.exports = {
  userAuthenticationRepository
};
