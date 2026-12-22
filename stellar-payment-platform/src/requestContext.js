'use strict';

const { AsyncLocalStorage } = require('async_hooks');

// Holds per-request data for the lifetime of the async work a request starts,
// so the logger can tag records without every call site passing an ID around.
const requestContext = new AsyncLocalStorage();

const runWithRequestContext = ({ traceId, correlationId } = {}, callback) =>
  requestContext.run({ traceId, correlationId }, callback);

const runWithTraceId = (traceId, callback, correlationId) =>
  runWithRequestContext({ traceId, correlationId: correlationId ?? traceId }, callback);

const getTraceId = () => requestContext.getStore()?.traceId;

const getCorrelationId = () => requestContext.getStore()?.correlationId;

module.exports = {
  runWithRequestContext,
  runWithTraceId,
  getTraceId,
  getCorrelationId,
};
