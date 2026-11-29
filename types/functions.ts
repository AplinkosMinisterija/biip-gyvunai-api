import { get, isEmpty } from 'lodash';
import moment from 'moment-timezone';
import { AuthUserRole } from '../services/api.service';

export const handlePagination = ({
  data,
  page,
  pageSize,
}: {
  data: any[];
  page: number;
  pageSize: number;
}) => {
  const start = (page - 1) * pageSize;
  const end = page * pageSize;
  const totalPages = Math.ceil(data.length / pageSize);
  const rows = data.slice(start, end);

  return { totalPages, rows };
};

export const sortByField = ({ data, field }: { data: any[]; field: string }) => {
  if (isEmpty(data)) return [];

  const isDesc = field[0] === '-';
  const sortField = isDesc ? field.slice(1) : field;
  const isNumberValue = typeof get(data[0], sortField) === 'number';

  return data.sort((first, second) => {
    if (isDesc) {
      if (isNumberValue) {
        return get(second, sortField) - get(first, sortField);
      } else {
        return get(second, sortField).localeCompare(get(first, sortField));
      }
    } else {
      if (isNumberValue) {
        return get(first, sortField) - get(second, sortField);
      } else {
        return get(first, sortField).localeCompare(get(second, sortField));
      }
    }
  });
};

export const searchByFields = ({
  data,
  searchFields,
  search,
}: {
  data: any[];
  searchFields: string[];
  search: string;
}) => {
  if (isEmpty(data)) return [];

  return data.filter((item) => {
    return searchFields
      .filter((searchField) => !!get(item, searchField))
      .some((searchField) => {
        return get(item, searchField)
          .toString()
          .toLocaleLowerCase()
          .includes(search.toLocaleLowerCase());
      });
  });
};

export const handleFormatResponse = ({
  data,
  all,
  page,
  pageSize,
  searchFields,
  search,
  sort,
}: {
  data: any[];
  page: number;
  search?: string;
  searchFields: string[];
  pageSize: number;
  sort?: string;
  all?: boolean;
}) => {
  if (searchFields && search) {
    data = searchByFields({
      data,
      search,
      searchFields,
    });
  }

  if (sort) {
    data = sortByField({
      data,
      field: sort,
    });
  }

  if (all) {
    return data;
  }

  const { rows, totalPages } = handlePagination({
    data,
    page,
    pageSize,
  });

  return {
    rows,
    total: data.length,
    pageSize,
    page,
    totalPages,
  };
};

export const isAdmin = (ctx: any) =>
  [AuthUserRole.ADMIN, AuthUserRole.SUPER_ADMIN].some((role) => role === ctx?.meta?.authUser?.type);

// Lauko `get`: reikšmę gauna tik administratorius, visiems kitiems (ir kvietimams be naudotojo)
// lauko atsakyme nėra. Toks laukas turi būti ir `ADMIN_ONLY_FIELDS`
// (modules/sanitizeClientParams.ts), kad ne administratorius jo negalėtų nei įrašyti, nei
// naudoti filtruodamas, ieškodamas ar rikiuodamas.
export const adminOnlyFieldValue = ({ ctx, value }: { ctx?: unknown; value?: unknown }) =>
  isAdmin(ctx) ? value : undefined;

export const formatDateTo = (date: Date | string) => {
  const formattedDate = moment.utc(date).tz('Europe/Vilnius');
  return formattedDate.endOf('day').toDate();
};

export const formatDateFrom = (date: Date | string) => {
  const formattedDate = moment.utc(date).tz('Europe/Vilnius');
  return formattedDate.startOf('day').toDate();
};
