import type { BaseUnit, MovementType, PackageType } from '../../models/constants.js';

export type Lang = 'fr' | 'en';
type L = Record<Lang, string>;
const l = (fr: string, en: string): L => ({ fr, en });

export const MOVEMENT_LABELS: Record<MovementType, L> = {
  INITIAL_STOCK: l('Stock initial', 'Initial stock'), PURCHASE_RECEIPT: l('Entrée de stock', 'Stock receipt'), SALE: l('Vente', 'Sale'), CUSTOMER_RETURN: l('Retour client', 'Customer return'), SUPPLIER_RETURN: l('Retour fournisseur', 'Supplier return'),
  DAMAGE: l('Produits endommagés', 'Damaged'), LOSS: l('Perte', 'Loss'), THEFT: l('Vol', 'Theft'), INTERNAL_CONSUMPTION: l('Consommation interne', 'Internal use'), ADJUSTMENT_IN: l('Correction (+)', 'Adjustment (+)'), ADJUSTMENT_OUT: l('Correction (−)', 'Adjustment (−)'),
  STOCKTAKING_CORRECTION: l('Inventaire physique', 'Stocktaking'), REVERSAL: l('Annulation', 'Reversal'),
};
export const UNIT_LABELS: Record<BaseUnit, L> = {
  PIECE: l('pièces', 'pieces'), BOTTLE: l('bouteilles', 'bottles'), BAG: l('sachets', 'bags'), PAIR: l('paires', 'pairs'), ROLL: l('rouleaux', 'rolls'), GRAM: l('g', 'g'), KILOGRAM: l('kg', 'kg'), MILLILITER: l('ml', 'ml'), LITER: l('litres', 'liters'), CENTIMETER: l('cm', 'cm'), METER: l('m', 'm'),
};
export const PACKAGE_LABELS: Record<PackageType, L> = { CARTON: l('carton', 'carton'), BOX: l('boîte', 'box'), PACK: l('paquet', 'pack'), CRATE: l('casier', 'crate'), SACK: l('sac', 'sack'), DOZEN: l('douzaine', 'dozen'), PALLET: l('palette', 'pallet') };
export const STATUS_LABELS: Record<string, L> = { IN: l('En stock', 'In stock'), LOW: l('Stock faible', 'Low stock'), OUT: l('Rupture de stock', 'Out of stock') };

export const COLUMN_LABELS = {
  date: l('Date', 'Date'), reference: l('Référence', 'Reference'), type: l('Type', 'Type'), product: l('Produit', 'Product'), sku: l('SKU', 'SKU'), barcode: l('Code-barres', 'Barcode'), category: l('Catégorie', 'Category'), supplier: l('Fournisseur', 'Supplier'), unit: l('Unité', 'Unit'),
  stock: l('Stock', 'Stock'), packages: l('Conditionné', 'Packaged'), minStock: l('Seuil', 'Threshold'), status: l('Statut', 'Status'), incoming: l('Entrée', 'In'), outgoing: l('Sortie', 'Out'), balance: l('Solde', 'Balance'), description: l('Description', 'Description'), user: l('Responsable', 'User'),
  quantity: l('Quantité', 'Quantity'), operations: l('Opérations', 'Operations'), currency: l('Devise', 'Currency'), salesValue: l('Ventes enregistrées', 'Recorded sales'), costOfGoodsSold: l('Coût des ventes', 'Cost of goods sold'), grossProfit: l('Marge brute estimée', 'Estimated gross profit'), value: l('Valeur', 'Value'),
  averageCost: l('Coût moyen', 'Average cost'), acquisitionValue: l("Valeur d'acquisition", 'Acquisition value'), potentialSalesValue: l('Valeur de vente potentielle', 'Potential sales value'), expected: l('Attendu', 'Expected'), counted: l('Compté', 'Counted'), difference: l('Écart', 'Difference'), countedBy: l('Compté par', 'Counted by'), note: l('Note', 'Note'),
  movements: l('Mouvements', 'Movements'), lastActivity: l('Dernière activité', 'Last activity'), opening: l("Stock d'ouverture", 'Opening stock'), closing: l('Stock de clôture', 'Closing stock'), received: l('Reçu', 'Received'), sold: l('Vendu', 'Sold'), removed: l('Autres sorties', 'Other out'), net: l('Variation nette', 'Net change'), averageDailySales: l('Ventes / jour', 'Sales / day'), daysRemaining: l('Jours restants (est.)', 'Days left (est.)'), discrepancies: l("Écarts d'inventaire", 'Stock discrepancies'), shortage: l('À réapprovisionner', 'To reorder'), positive: l('Écarts positifs', 'Positive differences'), negative: l('Écarts négatifs', 'Negative differences'), accuracy: l('Exactitude (lignes sans écart)', 'Accuracy (lines without difference)'), itemsCounted: l('Produits comptés', 'Items counted'), itemsUncounted: l('Non comptés', 'Not counted'),
} satisfies Record<string, L>;
export type ColumnKey = keyof typeof COLUMN_LABELS;

export const REPORT_TITLES = {
  inventory: l('Inventaire général', 'General inventory'), movements: l('Mouvements de stock', 'Stock movements'), sales: l('Ventes (quantités)', 'Sales quantities'), receipts: l('Réceptions de marchandises', 'Merchandise receipts'), 'customer-returns': l('Retours clients', 'Customer returns'), 'supplier-returns': l('Retours fournisseurs', 'Supplier returns'),
  losses: l('Dommages et pertes', 'Damage and loss'), 'low-stock': l('Stock faible', 'Low stock'), 'out-of-stock': l('Ruptures de stock', 'Out of stock'), stocktaking: l('Inventaire physique', 'Stocktaking'), valuation: l('Valorisation du stock', 'Inventory valuation'), 'stock-sheet': l('Fiche de stock', 'Stock sheet'), performance: l('Performance des produits', 'Product performance'), 'user-activity': l('Activité des utilisateurs', 'User activity'),
} satisfies Record<string, L>;
export const MISC = { period: l('Période', 'Period'), asOf: l('Situation au', 'As of'), generated: l('Généré le', 'Generated on'), by: l('par', 'by'), total: l('Total', 'Total'), page: l('Page', 'Page'), empty: l('Aucune donnée pour ces critères.', 'No data for these criteria.'), truncated: l('Liste limitée : exportez en Excel pour obtenir toutes les lignes.', 'List truncated: export to Excel for every row.'), of: l('sur', 'of') };
