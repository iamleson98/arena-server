/**
 * The copy sui renders on its own (select placeholders, empty states, table labels) in the
 * page's language. Wired once in the root layout through `setSuiStrings(() => suiStrings(i18n))`.
 */
import type { SuiStrings } from '#lib/sui/strings.js';
import type { I18n } from './index.ts';
import { localeInfo } from './locales.ts';

export function suiStrings({ locale, t }: I18n): SuiStrings {
	return {
		locale: localeInfo(locale).intl,
		openCalendar: t('sui.openCalendar'),
		chooseTime: t('sui.chooseTime'),
		today: t('sui.today'),
		selectPlaceholder: t('sui.selectPlaceholder'),
		searchPlaceholder: t('sui.searchPlaceholder'),
		noOptions: t('sui.noOptions'),
		noResults: t('sui.noResults'),
		expandNode: (label) => t('sui.expandNode', { label }),
		collapseNode: (label) => t('sui.collapseNode', { label }),
		treeAll: (label) => t('sui.treeAll', { label }),
		loadError: t('sui.loadError'),
		retry: t('sui.retry'),
		loading: t('sui.loading'),
		loadingMore: t('sui.loadingMore'),
		clearSelection: t('sui.clearSelection'),
		clearAll: t('sui.clearAll'),
		clearInput: t('sui.clearInput'),
		chooseOption: t('sui.chooseOption'),
		chooseOptions: t('sui.chooseOptions'),
		removeItem: (label) => t('sui.removeItem', { label }),
		showMore: (count, labels) => t('sui.showMore', { count, labels: labels.join(', ') }),
		showLess: t('sui.showLess'),
		checking: t('sui.checking'),
		formErrorTitle: t('sui.formErrorTitle'),
		errorSummaryTitle: t('sui.errorSummaryTitle'),
		tableExport: t('sui.tableExport'),
		tableExportLabel: t('sui.tableExportLabel'),
		tableColumns: t('sui.tableColumns'),
		tableColumnsLabel: t('sui.tableColumnsLabel'),
		tableVisibleColumns: t('sui.tableVisibleColumns'),
		tableEmpty: t('sui.tableEmpty'),
		tableRowCount: (count) => t('sui.tableRowCount', { count }),
		tableSelectedCount: (selected, total) => t('sui.tableSelectedCount', { selected, total }),
		tableRange: (from, to, total) => t('sui.tableRange', { from, to, total }),
		tablePagination: t('sui.tablePagination'),
		tablePage: (page) => t('sui.tablePage', { page }),
		tableRowsPerPage: t('sui.tableRowsPerPage'),
		tableRowsCaption: t('sui.tableRowsCaption'),
		tablePreviousPage: t('sui.tablePreviousPage'),
		tableNextPage: t('sui.tableNextPage'),
		tableSelectAll: t('sui.tableSelectAll'),
		tableSelectRow: (row) => t('sui.tableSelectRow', { row }),
		skeletonLoading: t('sui.skeletonLoading'),
		close: t('common.close')
	};
}
