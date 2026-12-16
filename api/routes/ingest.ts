import { Router } from 'express';
import {
  ingestSms,
  ingestScreenshot,
  listIngestJobs,
  getIngestJob,
} from '../controllers/ingestController.js';

const router = Router();

router.post('/sms', ingestSms);
router.post('/screenshot', ingestScreenshot);
router.get('/jobs', listIngestJobs);
router.get('/jobs/:jobId', getIngestJob);

export default router;
