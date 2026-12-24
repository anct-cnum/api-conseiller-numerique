const { Service } = require('feathers-mongodb');
const { NotFound, Conflict, GeneralError, Forbidden, BadRequest } = require('@feathersjs/errors');
const { ObjectId } = require('mongodb');
const logger = require('../../logger');
const { jwtDecode } = require('jwt-decode');
const { S3Client, DeleteObjectCommand, PutObjectCommand, GetObjectCommand } = require('@aws-sdk/client-s3');
const multer = require('multer');
const crypto = require('crypto');
const Joi = require('joi');
const {
  checkRoleCandidat,
  checkRoleConseiller,
  checkConseillerExist,
  checkCvExistsS3,
  checkConseillerHaveCV,
  verificationRoleUser,
  verificationCandidaturesRecrutee,
  archiverLaSuppression,
  echangeUserCreation,
  suppressionTotalCandidat,
  suppressionCv,
  suppressionCVConseiller,
  candidatSupprimeEmailPix,
  deleteMailSib,
} = require('./conseillers.function');
const {
  canActivate,
  authenticationGuard,
  authenticationFromRequest,
  rolesGuard,
  userIdFromRequestJwt,
  Role,
  checkAuth,
  schemaGuard,
  abort,
} = require('../../common/utils/feathers.utils');
const { userAuthenticationRepository } = require('../../common/repositories/user-authentication.repository');
const { createSexeAgeBodyToSchema, validateCreateSexeAgeSchema, conseillerGuard } = require('./create-sexe-age/utils/create-sexe-age.util');
const { countConseillersDoubles, setConseillerSexeAndDateDeNaissance } = require('./create-sexe-age/repositories/conseiller.repository');


exports.Conseillers = class Conseillers extends Service {
  constructor(options, app) {
    super(options);

    let db;
    app.get('mongoClient').then(mongoDB => {
      db = mongoDB;
    });

    const upload = multer();

    app.get('mongoClient').then(db => {
      this.Model = db.collection('conseillers');
    });

    app.post('/conseillers/createSexeAge', async (req, res) => {
      const db = await app.get('mongoClient');
      const query = createSexeAgeBodyToSchema(req.body);
      const userId = await userIdFromRequestJwt(app, req, res);
      if (!ObjectId.isValid(userId)) {
        return res.status(401).send({ message: 'Accès non autorisé' });
      }
      const user = await userAuthenticationRepository(db)(userId);
      const conseillerId = user.entity.oid;

      canActivate(
        authenticationGuard(authenticationFromRequest(req)),
        rolesGuard(user._id, [Role.Conseiller, Role.Candidat], () => user),
        schemaGuard(validateCreateSexeAgeSchema(query)),
        conseillerGuard(conseillerId, countConseillersDoubles(db))
      ).then(async () => {
        await setConseillerSexeAndDateDeNaissance(db)(conseillerId, query.sexe, query.dateDeNaissance).then(() => {
          res.send({ isUpdated: true });
        }).catch(error => {
          app.get('sentry').captureException(error);
          logger.error(error);
          res.status(409).send(new Conflict('La mise à jour a échoué, veuillez réessayer.').toJSON());
        });
      }).catch(routeActivationError => abort(res, routeActivationError));
    });

    app.post('/conseillers/cv', checkAuth, upload.single('file'), async (req, res) => {

      //Verification role candidat
      let userId = jwtDecode(req.feathers.authentication?.accessToken)?.sub;
      const candidatUser = await db.collection('users').findOne({ _id: new ObjectId(userId) });

      if (!candidatUser?.roles.includes('candidat') && !candidatUser?.roles.includes('conseiller')) {
        res.status(403).send(new Forbidden('User not authorized', {
          userId: userId
        }).toJSON());
        return;
      }

      const cvFile = req.file;
      if (cvFile === undefined) {
        res.status(400).send(new BadRequest('Erreur : cv non envoyé').toJSON());
        return;
      }
      //verification type PDF (ne pas faire confiance qu'au mime/type envoyé)
      const allowedExt = ['pdf'];
      const allowedMime = ['application/pdf'];
      const { fileTypeFromBuffer } = await import('file-type');
      const detectingFormat = await fileTypeFromBuffer(cvFile.buffer);
      if (detectingFormat === undefined || !allowedExt.includes(detectingFormat.ext) ||
        !allowedMime.includes(cvFile.mimetype) || !allowedMime.includes(detectingFormat.mime)) {
        res.status(400).send(new BadRequest('Erreur : format de CV non autorisé').toJSON());
        return;
      }

      //Verification taille CV (limite configurée dans variable env cv_file_max_size)
      let sizeCV = ~~(cvFile.size / (1024 * 1024)); //convertion en Mo
      if (sizeCV >= app.get('cv_file_max_size')) {
        res.status(400).send(new BadRequest('Erreur : Taille du CV envoyé doit être inférieure à ' + app.get('cv_file_max_size') + ' Mo').toJSON());
        return;
      }

      //Nom du fichier avec id conseiller + extension fichier envoyé
      let nameCVFile = candidatUser.entity.oid + '.' + detectingFormat.ext;

      //Vérification existance conseiller avec cet ID pour sécurité
      let conseiller = await db.collection('conseillers').findOne({ _id: new ObjectId(candidatUser.entity.oid) });
      if (conseiller === null) {
        res.status(404).send(new NotFound('Conseiller not found', {
          conseillerId: candidatUser.entity.oid
        }).toJSON());
        return;
      }

      //Chiffrement du CV
      const cryptoConfig = app.get('crypto');
      let key = crypto.createHash('sha256').update(cryptoConfig.key).digest('base64').substring(0, 32);
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv(cryptoConfig.algorithm, key, iv);
      const bufferCrypt = Buffer.concat([iv, cipher.update(cvFile.buffer), cipher.final()]);

      //initialisation AWS
      const awsConfig = app.get('aws');
      const client = new S3Client({
        region: awsConfig.region,
        credentials: {
          accessKeyId: awsConfig.access_key_id,
          secretAccessKey: awsConfig.secret_access_key,
        },
        endpoint: awsConfig.endpoint,
      });

      //Suppression de l'ancien CV si présent dans S3 et dans MongoDb
      if (conseiller.cv?.file) {
        await db.collection('conseillers').updateOne({ _id: conseiller._id }, { $set: { 'cv.suppressionEnCours': true } });
        let paramsDelete = { Bucket: awsConfig.cv_bucket, Key: conseiller.cv.file };
        const command = new DeleteObjectCommand(paramsDelete);
        await client.send(command).then(async () => {
          try {
            await suppressionCVConseiller(db, conseiller);
          } catch (error) {
            app.get('sentry').captureException(error);
            logger.error(error);
            res.status(500).send(new GeneralError('La suppression du CV dans MongoDb a échoué').toJSON());
            return;
          }
        }).catch(error => {
          logger.error(error);
          app.get('sentry').captureException(error);
          res.status(500).send(new GeneralError('La suppression du CV du dépôt a échoué, veuillez réessayer plus tard.').toJSON());
          return;
        });
      }
      try {
        let params = { Bucket: awsConfig.cv_bucket, Key: nameCVFile, Body: bufferCrypt };
        const command = new PutObjectCommand(params);
        await client.send(command).then(() => {
          const cv = {
            file: nameCVFile,
            extension: detectingFormat.ext,
            date: new Date()
          };

          db.collection('conseillers').updateMany({ email: conseiller.email },
            {
              $set: {
                cv: cv
              }
            });
          db.collection('misesEnRelation').updateMany({ 'conseillerObj.email': conseiller.email },
            {
              $set: {
                'conseillerObj.cv': cv
              }
            });
        }).catch(error => {
          app.get('sentry').captureException(error);
          logger.error(error);
          res.status(500).send(new GeneralError('Le dépôt du cv a échoué, veuillez réessayer plus tard.').toJSON());
          return;
        });
      } catch (error) {
        logger.error(error);
        app.get('sentry').captureException(error);
        res.status(500).send(new GeneralError('Le dépôt du cv a échoué, veuillez réessayer plus tard.').toJSON());
        return;
      }
      res.send({ isUploaded: true });
    });

    app.delete('/conseillers/:id/cv', checkAuth, async (req, res) => {
      let userId = jwtDecode(req.feathers.authentication?.accessToken)?.sub;
      const user = await db.collection('users').findOne({ _id: new ObjectId(userId) });
      if (!checkRoleCandidat(user, req) && !checkRoleConseiller(user, req)) {
        res.status(403).send(new Forbidden('User not authorized', {
          userId: userId
        }).toJSON());
        return;
      }
      const conseiller = await checkConseillerExist(db, req.params.id, user, res);

      if (!checkConseillerHaveCV(conseiller)) {
        res.status(404).send(new NotFound('CV not found for this conseiller', {
          conseillerId: user.entity.oid
        }).toJSON());
        return;
      }
      try {
        await checkCvExistsS3(app)(conseiller);
        await db.collection('conseillers').updateOne({ _id: conseiller._id }, { $set: { 'cv.suppressionEnCours': true } });
        await suppressionCv(conseiller.cv, app);
        await suppressionCVConseiller(db, conseiller);
        return res.send({ deleteSuccess: true });
      } catch (error) {
        app.get('sentry').captureException(error);
        logger.error(error);
        return res.status(500).send(new GeneralError('Une erreur est survenue lors de la suppression du CV').toJSON());
      }
    });

    app.get('/conseillers/:id/cv', checkAuth, async (req, res) => {

      //Verification rôle candidat / structure / admin pour accéder au CV : si candidat alors il ne peut avoir accès qu'à son CV
      let userId = jwtDecode(req.feathers.authentication?.accessToken)?.sub;
      const user = await db.collection('users').findOne({ _id: new ObjectId(userId) });
      if (!checkRoleCandidat(user, req) && !checkRoleConseiller(user, req) && !user?.roles.includes('structure') && !user?.roles.includes('admin')) {
        res.status(403).send(new Forbidden('User not authorized', {
          userId: userId
        }).toJSON());
        return;
      }

      //Verification existence du conseiller associé
      let conseiller = await db.collection('conseillers').findOne({ _id: new ObjectId(req.params.id) });
      if (conseiller === null) {
        res.status(404).send(new NotFound('Conseiller not found', {
          conseillerId: user.entity.oid
        }).toJSON());
        return;
      }

      //Verification existence CV du conseiller
      if (!conseiller.cv?.file) {
        res.status(404).send(new NotFound('Le CV du conseiller n\'existe plus', {
          conseillerId: user.entity.oid
        }).toJSON());
        return;
      }

      //Récupération du CV crypté
      const awsConfig = app.get('aws');
      const client = new S3Client({
        region: awsConfig.region,
        credentials: {
          accessKeyId: awsConfig.access_key_id,
          secretAccessKey: awsConfig.secret_access_key,
        },
        endpoint: awsConfig.endpoint,
      });

      let params = { Bucket: awsConfig.cv_bucket, Key: conseiller.cv.file };
      const command = new GetObjectCommand(params);
      await client
      .send(command)
      .then(async data => {
        const cryptoConfig = app.get('crypto');
        const key = crypto
        .createHash('sha256')
        .update(cryptoConfig.key)
        .digest('base64')
        .substring(0, 32);
        const file = await data.Body.transformToByteArray();
        // @ts-ignore: Unreachable code error
        const iv = file.slice(0, 16);
        // @ts-ignore: Unreachable code error
        const decipher = crypto.createDecipheriv(
          cryptoConfig.algorithm,
          key,
          iv,
        );
        const bufferDecrypt = Buffer.concat([
          // @ts-ignore: Unreachable code error
          decipher.update(file.slice(16)),
          decipher.final(),
        ]);

        res.send(bufferDecrypt);
      })
      .catch(error => {
        logger.error(error);
        app.get('sentry').captureException(error);
        res.status(500).send(new GeneralError('La récupération du cv a échoué.').toJSON());
      });
    });

    app.delete('/conseillers/:id/candidature', async (req, res) => {
      const roles = ['admin', 'candidat'];
      let user;
      const actionUser = req.query.actionUser;
      const id = req.params.id;
      const motif = req.query.motif;
      const conseiller = await this.find({
        query: {
          _id: new ObjectId(id),
          $limit: 1,
        }
      });
      if (conseiller.total === 0) {
        res.status(404).send(new NotFound('Conseiller non trouvé', {
          id
        }).toJSON());
        return;
      }
      const { nom, prenom, email, cv } = conseiller.data[0];
      const candidat = {
        nom,
        prenom,
        email
      };
      const instructionSuppression = motif === 'doublon' ? { '_id': new ObjectId(id), 'email': email } : { 'email': email };
      const nbDoublonsReel = await db.collection('conseillers').countDocuments({ 'email': email });
      const estDoublon = motif === 'doublon' && nbDoublonsReel > 1;
      const aDoublonRecrute = await db.collection('conseillers').countDocuments({ 'email': email, 'statut': 'RECRUTE' });
      const tableauCandidat = await db.collection('conseillers').find(instructionSuppression).toArray();
      let instructionSuppressionMER = motif === 'doublon' ?
        { 'conseiller.$id': new ObjectId(id), 'conseillerObj.email': email, 'statut': {} } :
        { 'conseillerObj.email': email, 'statut': {} };
      instructionSuppressionMER.statut = { $in: [
        'finalisee_rupture',
        'terminee',
        'terminee_naturelle'
      ] };

      const misesEnRelations = await db.collection('misesEnRelation').aggregate([
        { $match: instructionSuppressionMER },
        { $project: {
          statut: 1, conseillerId: '$conseillerObj._id', structureId: '$structureObj._id', dateRecrutement: 1, dateDebutDeContrat: 1, dateFinDeContrat: 1,
          typeDeContrat: 1, reconventionnement: 1, miseEnRelationReconventionnement: 1, miseEnRelationConventionnement: 1,
          phaseConventionnement: 1, dateRupture: 1, motifRupture: 1
        } }
      ]).toArray();

      if (estDoublon && tableauCandidat[0]?.ruptures?.length > 0) {
        res.status(409).send(new Conflict('Ce doublon possède un historique de ruptures, veuillez supprimer le bon doublon', {
        }).toJSON());
        return;
      }
      await verificationRoleUser(db, jwtDecode, req, res)(roles).then(userIdentifier => {
        user = userIdentifier;
        if (user.roles.includes('candidat')) {
          if (user.entity.oid.toString() !== conseiller.data[0]._id.toString()) {
            throw new Forbidden('Vous n\'avez pas l\'autorisation', {
              id
            }).toJSON();
          }
        }
        return;
      }).then(() => {
        return verificationCandidaturesRecrutee(app, res)(tableauCandidat, id);
      }).then(() => {
        return archiverLaSuppression(app)(tableauCandidat, user, motif, actionUser, misesEnRelations);
      }).then(() => {
        return suppressionTotalCandidat(app)(tableauCandidat);
      }).then(() => {
        if (estDoublon && aDoublonRecrute === 0) {
          return echangeUserCreation(app)(email);
        }
        return;
      }).then(() => {
        if (cv?.file && !estDoublon) {
          return suppressionCv(cv, app).catch(error => {
            logger.error(error);
            app.get('sentry').captureException(error);
            res.status(500).send(new GeneralError('La suppression du cv a échoué.').toJSON());
          });
        }
        return;
      }).then(async () => {
        if (!estDoublon) {
          await candidatSupprimeEmailPix(db, app)(candidat);
          await deleteMailSib(app)(candidat.email);
        }
        return;
      }).then(() => {
        res.send({ deleteSuccess: true });
        return;
      }).catch(error => {
        logger.error(error);
        app.get('sentry').captureException(error);
        return res.status(500).send(new GeneralError('Une erreur est survenue lors de la suppression de la candidature, veuillez réessayer.').toJSON());
      });
    });

    app.patch('/conseillers/update_disponibilite/:id', checkAuth, async (req, res) => {
      const accessToken = req.feathers?.authentication?.accessToken;
      const userId = jwtDecode(accessToken).sub;
      const user = await db.collection('users').findOne({ _id: new ObjectId(userId) });
      const idConseiller = req.params.id;
      const { disponible } = req.body;
      const updatedAt = new Date();
      const disponibleValidation = Joi.boolean().required().error(new Error('Le format de la disponibilité est invalide')).validate(disponible);
      if (disponibleValidation.error) {
        res.status(400).json(new BadRequest(disponibleValidation.error));
        return;
      }
      const conseiller = await db.collection('conseillers').findOne({ _id: new ObjectId(idConseiller) });
      if (!conseiller) {
        res.status(404).send(new NotFound('Conseiller n\'existe pas', {
          idConseiller,
        }).toJSON());
        return;
      }
      if (String(conseiller._id) !== String(user.entity.oid)) {
        res.status(403).send(new Forbidden('User not authorized', {
          userId
        }).toJSON());
        return;
      }
      try {
        await db.collection('conseillers').updateOne({ _id: conseiller._id }, { $set: { disponible, updatedAt } });
        await db.collection('misesEnRelation').updateMany({ 'conseiller.$id': conseiller._id },
          { $set: {
            'conseillerObj.disponible': disponible,
            'conseillerObj.updatedAt': updatedAt
          } });
      } catch (err) {
        app.get('sentry').captureException(err);
        logger.error(err);
      }
      try {
        if (disponible) {
          //Si disponible suppression des mises en relation autres que celles finalisées et reconventionnement, pour régénération par le CRON
          await db.collection('misesEnRelation').deleteMany({
            'conseiller.$id': conseiller._id,
            'statut': { '$in': ['nouvelle', 'nonInteressee', 'interessee'] } });
        }
      } catch (err) {
        app.get('sentry').captureException(err);
        logger.error(err);
      }
      res.send({ disponible });
    });

    app.patch('/conseillers/confirmation-email/:token', async (req, res) => {
      const tokenChangementMail = req.params.token;
      let conseiller = '';
      const existTokenMailPro = await db.collection('conseillers').findOne({ 'tokenChangementMailPro': tokenChangementMail });
      const existTokenMail = await db.collection('conseillers').findOne({ 'tokenChangementMail': tokenChangementMail });
      if (existTokenMail) {
        conseiller = existTokenMail;
      }
      if (existTokenMailPro && !conseiller) {
        conseiller = existTokenMailPro;
      }
      if (!conseiller) {
        logger.error(`Token inconnu: ${tokenChangementMail}`);
        res.status(404).send(new NotFound('Conseiller not found', {
          tokenChangementMail
        }).toJSON());
        return;
      }
      if (!conseiller?.mailAModifier && !conseiller?.mailProAModifier) {
        res.status(404).send(new NotFound('mailAModifier not found').toJSON());
        return;
      }
      if (existTokenMail) {
        try {
          await db.collection('conseillers').updateMany({ email: conseiller.email }, {
            $set: { email: conseiller.mailAModifier.toLowerCase() },
            $unset: {
              mailAModifier: '',
              tokenChangementMail: '',
              tokenChangementMailCreatedAt: ''
            }
          });
          await db.collection('misesEnRelation').updateMany({ 'conseillerObj.email': conseiller.email }, {
            $set: { 'conseillerObj.email': conseiller.mailAModifier.toLowerCase() },
            $unset: {
              'conseillerObj.mailAModifier': '',
              'conseillerObj.tokenChangementMail': '',
              'conseillerObj.tokenChangementMailCreatedAt': ''
            }
          });
        } catch (err) {
          app.get('sentry').captureException(err);
          logger.error(err);
        }
        res.send({ 'email': conseiller.mailAModifier.toLowerCase(), 'isEmailPro': false });
      } else {
        try {
          await this.patch(conseiller._id, {
            $set: { emailPro: conseiller.mailProAModifier.toLowerCase() },
            $unset: {
              mailProAModifier: '',
              tokenChangementMailPro: '',
              tokenChangementMailProCreatedAt: ''
            }
          });
          await db.collection('misesEnRelation').updateMany({ 'conseiller.$id': conseiller._id }, {
            $set: { 'conseillerObj.emailPro': conseiller.mailProAModifier.toLowerCase() },
            $unset: {
              'conseillerObj.mailProAModifier': '',
              'conseillerObj.tokenChangementMailPro': '',
              'conseillerObj.tokenChangementMailProCreatedAt': ''
            }
          });
        } catch (err) {
          app.get('sentry').captureException(err);
          logger.error(err);
        }
        res.send({ 'emailPro': conseiller.mailProAModifier.toLowerCase(), 'isEmailPro': true });
      }
    });


  }
};
