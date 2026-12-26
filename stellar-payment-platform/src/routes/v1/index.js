const express = require('express');

const userRoutes = require('./userRoutes');
const receiptRoutes = require('./receiptRoutes');
const contractRoutes = require('./contractRoutes');
const webhookRoutes = require('./webhookRoutes');
const statsRoutes = require('./statsRoutes');
const historyRoutes = require('./historyRoutes');
const exportRoutes = require('./exportRoutes');
const accountExportRoutes = require('./accountExportRoutes');
const paymentRoutes = require('./paymentRoutes');

module.exports = (redisClient) => {
  const router = express.Router();

  const federationRoutes = require('./federationRoutes')(redisClient);
  const adminRoutes = require('./adminRoutes')(redisClient);

  router.use('/', userRoutes);
  router.use('/', federationRoutes);
  router.use('/', receiptRoutes);
  router.use('/', contractRoutes);
  router.use('/', historyRoutes);
  router.use('/', exportRoutes);
  router.use('/', webhookRoutes(redisClient));
  router.use('/', paymentRoutes(redisClient));
  router.use('/', require('./renewalRoutes')(redisClient));
  router.use('/', require('./walletChallengeRoutes')());
  router.use('/', statsRoutes(redisClient));
  router.use('/', adminRoutes);

  return router;
};
