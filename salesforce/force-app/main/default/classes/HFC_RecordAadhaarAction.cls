/**
 * Agent action: park the Aadhaar against the loan application and mark it verified.
 * Validation is simulated, as agreed with Hero FinCorp; no external service is called.
 */
public with sharing class HFC_RecordAadhaarAction {

    public class Request {
        @InvocableVariable(label='Opportunity Id' description='Id of the loan application returned by the PAN verification.' required=true)
        public String opportunityId;
        @InvocableVariable(label='Content Document Id' description='Optional Id of the uploaded Aadhaar file (ContentDocument). Leave blank to use the newest unfiled document on the loan application.')
        public String contentDocumentId;
    }

    public class Response {
        @InvocableVariable(label='Success' description='True when the Aadhaar was filed and verified.')
        public Boolean success;
        @InvocableVariable(label='Document Title' description='Title the document was filed under.')
        public String documentTitle;
        @InvocableVariable(label='Checklist Status' description='Document checklist status after this step.')
        public String checklistStatus;
        @InvocableVariable(label='Next Document' description='The next document to ask for, blank when complete.')
        public String nextDocument;
        @InvocableVariable(label='Message' description='Summary of the result to relay to the user.')
        public String message;
    }

    @InvocableMethod(label='HFC: Record Aadhaar'
        description='Files the uploaded Aadhaar against the loan application (Opportunity) and marks it verified.'
        category='HFC Document Collection')
    public static List<Response> record(List<Request> requests) {
        List<Response> out = new List<Response>();
        for (Request req : requests) {
            Response r = new Response();
            r.success = false;
            try {
                Opportunity opp = HFC_DocAgentService.load(Id.valueOf(req.opportunityId));
                Id docId = HFC_DocAgentService.resolveDocument(opp.Id, req.contentDocumentId);
                if (docId == null) {
                    r.message = 'No Aadhaar document was found on loan application ' + opp.Name + '. Please upload the Aadhaar and try again.';
                    out.add(r);
                    continue;
                }
                r.documentTitle = HFC_DocAgentService.fileAs(docId, HFC_DocAgentService.AADHAAR_PREFIX, opp.PAN_Number__c);
                opp.Aadhaar_Status__c = 'Verified';
                opp.Document_Checklist_Status__c = HFC_DocAgentService.checklistFor(opp.Aadhaar_Status__c, opp.RC_Status__c);
                update opp;
                r.success = true;
                r.checklistStatus = opp.Document_Checklist_Status__c;
                r.nextDocument = HFC_DocAgentService.nextDocument(opp.Aadhaar_Status__c, opp.RC_Status__c);
                r.message = 'Aadhaar validated and filed as "' + r.documentTitle + '" on ' + opp.Name + '.';
            } catch (Exception e) {
                r.message = 'Could not record the Aadhaar: ' + e.getMessage();
            }
            out.add(r);
        }
        return out;
    }
}
