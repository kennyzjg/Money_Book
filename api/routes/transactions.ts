import { Router } from 'express';
import {
  listTransactions,
  getTransaction,
  createTransaction,
  updateTransaction,
  deleteTransaction,
  batchCreateTransactions,
} from '../controllers/transactionController.js';
import { importBillRows, getBillImportRules } from '../controllers/billImportController.js';

const router = Router();

// 注意：/batch、/import-bill-rows、/bill-import-rules 必须在 /:id 之前，避免被通配匹配
router.get('/', listTransactions);
router.get('/bill-import-rules', getBillImportRules);
router.post('/', createTransaction);
router.post('/batch', batchCreateTransactions);
router.post('/import-bill-rows', importBillRows);
router.get('/:id', getTransaction);
router.put('/:id', updateTransaction);
router.delete('/:id', deleteTransaction);

export default router;
